# Executor–Scheduler Cross-Branch Reconciliation Matrix

**Status:** audit baseline only; no code reconciliation has been applied.  
**Created from:** `8440c484f0e7f3ed599561228c6209e50be4477d` (PR #683 current parent HEAD at audit time).  
**Purpose:** establish a deterministic, file-by-file review boundary before any integration of PR #603 (Executor/Gateway) with PR #683 (Scheduler/Directory/Ledger admission).

## 1. Exact comparison baseline

| Item | Exact value |
|---|---|
| Repository | `mohammadrezayaghoobi123-dev/Chat-gpt` |
| PR #603 HEAD | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` |
| PR #603 base HEAD | `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27` |
| PR #683 HEAD | `8440c484f0e7f3ed599561228c6209e50be4477d` |
| PR #683 base HEAD | `d6997b6c728af3c21d1c2b41928575d64ecc8122` |
| Common merge base used for path-set comparison | `b32a6f4a0385a75dc323265b1957dd6fb82b4559` |
| PR #603 changed paths from common base | 81 |
| PR #683 changed paths from common base | 109 |
| Shared changed paths | **41** |
| Branch relation | DIVERGED; do not bulk merge, rebase, or cherry-pick |

The 41 count is an overlap of changed path names, **not** proof that every path has conflicting hunks. No semantic conflict classification is asserted until each file's exact blob and patch are inspected against both branch heads.

## 2. Mandatory decision record per path

For every row below, reviewers must record:
1. blob SHA at the common base, PR #603 head, and PR #683 head;
2. exact changed hunks and behavioral delta on each side;
3. owning service and authoritative writer for the data/contract;
4. schema/migration compatibility and replay behavior;
5. tenant, project, task, environment, operation, claim-generation and lease-generation scope effects;
6. tests that prove positive, negative, replay, concurrency, and rollback behavior;
7. disposition: `KEEP_603`, `KEEP_683`, `PORT_SELECTED_HUNKS`, `REWRITE_ATOMICALLY`, or `NO_CHANGE`;
8. reviewer evidence and exact combined-candidate SHA.

Until these fields are completed, disposition remains `UNINSPECTED`. Do not infer the correct side from branch recency or test counts.

## 3. Shared path inventory

| # | Path | Review domain | Disposition |
|---:|---|---|---|
| 1 | `.gitleaks.toml` | Security allowlist / scope integrity | PARTIAL_REVIEW — exact-scope additions inventoried; necessity UNKNOWN; oracle/matrix absent |
| 2 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js` | Ledger admission contract | PARTIAL_REVIEW — #683 baseline; preserve/rewrite #603 security regression cases; see §11 |
| 3 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-claim-candidate-lease-lifecycle.test.js` | Claim / lease lifecycle | PARTIAL_REVIEW — matching test titles, fixture/body equivalence still unproven; see §14 |
| 4 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | Clock / monotonicity | PARTIAL_REVIEW — same test count, schema assertion title differs; assertion equivalence unproven; see §14 |
| 5 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js` | Execution start | PARTIAL_REVIEW — #683 baseline; #603-only regression assertions require cross-file coverage search; see §11 |
| 6 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-idempotency-scope.test.js` | Idempotency / tenant scope | PARTIAL_REVIEW — same test titles; helper/assertion equivalence still unproven; see §14 |
| 7 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-lease-renewal-eligibility.test.js` | Lease renewal | PARTIAL_REVIEW — keep #683 Permit contract; retain exact-expiry regression after cross-file check; see §11 |
| 8 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js` | Ledger readiness / schema | KEEP_683 baseline (schema v31); cross-lineage migration assertions required |
| 9 | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | Tenant scope migration | PORT_SELECTED_HUNKS (restore/rewrite stale-Candidate v24 regression under canonical migration identity) |
| 10 | `cloud-engineering-connector/cloudflare-test/task-admission-test-helper.js` | Admission test fixture / proof shape | KEEP_683 — canonical Registry-linked Scheduler/Directory proofs; guarded test-only VERIFYING seed with exact scope/read-back |
| 11 | `cloud-engineering-connector/cloudflare-test/tenant-directory-execution-start.test.js` | Directory execution-start boundary | PARTIAL_REVIEW — retain #683 key lifecycle cases; remaining #603 assertions need cross-file check; see §11 |
| 12 | `cloud-engineering-connector/identity/tenant-directory-signer-assertion.js` | Signed Directory assertion contract | KEEP_683 (tds1/tds2 operation versioning + key lifecycle) |
| 13 | `cloud-engineering-connector/orchestrator-admission.js` | Scheduler/Ledger admission orchestration | KEEP_683 (optional validated Registry linkage digest; canonical contract) |
| 14 | `cloud-engineering-connector/orchestrator-execution-permit.js` | Execution permit / authorization | KEEP_683 (Start + Lease-renewal permit; bounded verify-only key grace) |
| 15 | `cloud-engineering-connector/orchestrator-ledger.js` | Ledger authority, schema, transaction boundaries | KEEP_683 source baseline; BLOCKED on migration-ID collision (§10) |
| 16 | `cloud-engineering-connector/orchestrator-protocol.js` | Cross-service protocol / canonical contract | NO_CHANGE for canonical comparator only; other deltas/callers UNINSPECTED |
| 17 | `cloud-engineering-connector/orchestrator-worker-identity.js` | Worker identity / trust boundary | KEEP_683 (registry outbox claim + lease-renewal reservation + canonical comparator) |
| 18 | `cloud-engineering-connector/package.json` | Runtime and test dependency contract | PARTIAL_REVIEW — #683 expands static checks for Registry modules and adds dry-run commands; no dependency lockfile/runtime validation performed |
| 19 | `cloud-engineering-connector/platform-admission-directory-signer/worker.js` | Directory Signer trust and reservation issuance | KEEP_683 (Registry reservation + exact scope/environment binding) |
| 20 | `cloud-engineering-connector/platform-admission-directory-signer/wrangler.toml` | Directory Signer deployment bindings | PARTIAL_REVIEW — #683 adds TENANT_REGISTRY binding only under staging; default env remains unqualified |
| 21 | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | Scheduler intent queue | PARTIAL_REVIEW — #683 evidence contract stronger; #603 quota/expiry/UNKNOWN regression inventory needs cross-file coverage; see §12 |
| 22 | `cloud-engineering-connector/platform-admission-scheduler/vitest.config.js` | Scheduler test isolation/config | NO_CHANGE (identical exact blob on both heads) |
| 23 | `cloud-engineering-connector/platform-admission-scheduler/worker.js` | Scheduler admission behavior | PARTIAL_REVIEW — #683 adds completion-evidence validator and Registry bindings; caller/queue transition call graph still pending; see §12 |
| 24 | `cloud-engineering-connector/platform-admission-scheduler/wrangler.test.toml` | Scheduler test bindings | NO_CHANGE (identical exact blob on both heads) |
| 25 | `cloud-engineering-connector/platform-admission-scheduler/wrangler.toml` | Scheduler deployment bindings / namespace | NO_CHANGE (identical blob on both exact heads) |
| 26 | `cloud-engineering-connector/platform-admission-signer/cloudflare-test/issuance-registry.test.js` | Admission signer issuance | KEEP_683 — adds changed-proof-identity retry rejection and cross-scope JTI/admission replay fencing |
| 27 | `cloud-engineering-connector/platform-admission-signer/vitest.config.js` | Admission signer test isolation/config | NO_CHANGE (identical exact blob on both heads) |
| 28 | `cloud-engineering-connector/platform-admission-signer/worker.js` | Admission grant issuance / signing authority | KEEP_683 — preserves Registry-observed keyset and enforces Scheduler/Directory proof identity on idempotent retry |
| 29 | `cloud-engineering-connector/platform-admission-signer/wrangler.toml` | Admission signer deployment bindings | NO_CHANGE (identical blob on both exact heads) |
| 30 | `cloud-engineering-connector/test/cloudflare-workers-stub.js` | Worker RPC / Durable Object test semantics | NO_CHANGE — only class declaration order differs; same constructors/fields/behavior |
| 31 | `cloud-engineering-connector/test/orchestrator-admission.test.js` | Admission integration regression | PARTIAL_REVIEW — #603-only cryptographic signer-keyset-version binding test must be retained or equivalent coverage proven |
| 32 | `cloud-engineering-connector/test/orchestrator-protocol-canonical-order.test.js` | Canonical serialization / digest stability | NO_CHANGE (same exact test blob on both heads) |
| 33 | `cloud-engineering-connector/test/platform-admission-directory-signer.test.js` | Directory Signer contract tests | KEEP_683 — adds base-contract Registry-field exclusion and malformed revoked-key fail-closed tests |
| 34 | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | Scheduler integration tests | PARTIAL_REVIEW — #683 adds Registry/Receipt/proof-retry controls; preserve #603 UNKNOWN/COMMITTED reconciliation, oversized-body and lease-release cases |
| 35 | `cloud-engineering-connector/test/platform-admission-signer.test.js` | Admission signer tests | KEEP_683 — adds Registry linkage propagation/substitution and invalid-proof high-water atomicity tests |
| 36 | `cloud-engineering-connector/test/worker.test.js` | Worker routing / authorization | PARTIAL_REVIEW — 134 vs 135 cases; six-tool declaration and task_submit contract wording changed; full assertion equivalence pending |
| 37 | `cloud-engineering-connector/worker.js` | Main Worker composition and route boundary | KEEP_683 composition; candidate PORT_SELECTED_HUNKS for Executor route only, dependency closure pending |
| 38 | `cloud-engineering-connector/wrangler.toml` | Connector deployment bindings / environment authority | PARTIAL_REVIEW — TenantRegistry binding/export and environment markers are staging-only; default config has no Registry binding |
| 39 | `security/tests/test_full_history_scan_orchestration.py` | Full-history secret scan completeness | PARTIAL_REVIEW — 10 current tests omit earlier count/parity preflight cases; exact eligible-commit reconciliation pending; see §13 |
| 40 | `security/tests/test_gitleaks_allowlist_integrity.py` | Allowlist integrity regression | PARTIAL_REVIEW — scope/adversarial tests inventoried; exact behavior execution and independent necessity oracle absent; see §13 |
| 41 | `security/validate_gitleaks_allowlists.py` | Security policy validation | PARTIAL_REVIEW — function inventory stable but validator body/oracle and all 45 exact entries not independently proven; see §13 |

## 4. Review order and hard gates

Review in this order; do not begin with low-risk documentation or formatting changes:

1. **Authority and scope:** `orchestrator-ledger.js`, `orchestrator-admission.js`, `orchestrator-protocol.js`, `orchestrator-worker-identity.js`, Directory Signer assertion and worker.
2. **Schema and transaction safety:** Ledger migrations/readiness tests, idempotency, clock high-water, claim/lease lifecycle, execution-start.
3. **Scheduler contract:** Scheduler worker, namespace/environment bindings, intent queue, Scheduler tests.
4. **Signer boundaries:** Platform Admission Signer worker/config/tests and Directory Signer config/tests.
5. **Runtime composition:** connector Worker, Wrangler bindings, execution permit.
6. **Test fixtures and security controls:** shared stubs, fixtures, package/test configuration, Gitleaks policy and full-history scanner.

### Stop conditions

Stop the integration candidate and keep it unmergeable if any of the following is found:
- two services claim authority over the same mutable state;
- environment or scheduler namespace is caller-controlled rather than deployment-owned/authenticated;
- Registry reservation proof is not bound to the exact Task Admission identity and canonical digest;
- idempotency scope omits tenant or generation fences;
- migration history is replayed, renumbered, or applied on an incompatible parent;
- a test helper bypasses the production authorization/transaction boundary;
- security allowlists broaden without exact merge/ref binding;
- any required negative, replay, concurrency, or rollback test is missing.

## 5. Acceptance criteria for a combined candidate

A combined candidate may be created only after all 41 rows have a documented disposition and the selected changes are applied in a new isolated branch from an explicitly chosen parent SHA.

The combined candidate must then pass on its **own exact HEAD**:
- complete unit/integration test suite;
- type/syntax/build and Wrangler configuration checks;
- schema migration replay/readiness and rollback-safety tests;
- idempotency, replay, cross-tenant, stale-generation and partial-failure tests;
- npm audit;
- Gitleaks allowlist integrity and full-history scan across all fetched refs and merge-resolution diffs;
- Sonar Quality Gate with new-code coverage gap explicitly addressed;
- independent hostile review of authority, trust boundaries and failure modes.

Separate green checks on #603 and #683 do not transfer to the combined tree. No merge, deployment, staging mutation, Main or Production mutation is authorized by this audit.

## 6. Current disposition

**No path is yet approved for porting.** This document records the comparison scope and review protocol only. The first implementation change must follow completed inspection and RED-first tests for the selected atomic contract.


## 7. First atomic inspection — authority, admission, and signer boundaries

**Inspection completed:** 2026-12-16. This is a read-only comparison of exact blobs at the baseline heads above. It is not a full 41-file review.

### 7.1 Ledger — migration lineage and admission authority

| Evidence | PR #603 | PR #683 | Finding |
|---|---|---|---|
| `orchestrator-ledger.js` blob | `47b94988bd86515ea5f1caf6bf4db6739a689078` | `07ec71bafba419826dc1a02163016538e85532f5` | Different implementation lineage |
| Readiness schemaVersion | 24 | 31 | Seven schema versions of divergence; migration histories cannot be substituted |
| Registry linkage digest in immutable Task Admission Receipt | Not present in inspected #603 Ledger source | Schema v31 adds `registry_linkage_digest` and verifies column readiness | #683 is the required parent for Registry-bound admission |
| Pre-admission Registry claim intent | No `prepareRegistryClaimForAdmission` implementation in inspected #603 Ledger source | Present; verifies Scheduler assertion and uses Directory discovery | Do not replace #683 Ledger with #603 Ledger |
| Registry terminalization fence | No corresponding Registry-binding check in inspected #603 transition path | `hasRegistryTerminalizationBinding` gates terminal transitions | #683 has stronger fail-closed Registry boundary |
| Artifact verification | `VERIFYING` returns `ARTIFACT_VERIFICATION_UNAVAILABLE` | Same fail-closed behavior | Preserve the fail-closed behavior; neither branch supplies the verifier |

**Decision:** `KEEP_683` for Ledger authority, schema/migration lineage, Registry linkage, pre-admission claim-intent persistence, and Registry terminalization guard. Any Executor-only Ledger behavior from #603 must be isolated as selected hunks and ported onto the #683 schema/transaction model, with RED-first tests. Never transplant the full #603 Ledger file or its v24 readiness baseline.

### 7.2 Admission contract — digest scope

| Evidence | PR #603 | PR #683 |
|---|---|---|
| `orchestrator-admission.js` blob | `81c7abb2005225697ce649cb4f43f9535d43bcce` | `c8f86379455d012e50166641f4b05164a6eba9d2` |
| `taskAdmissionRequestDigest` | Binds principal, tenant, project, task, task/resource digests, idempotency digest, input hash, admission ID | Same fields, plus optional validated `registryLinkageDigest` |
| Scheduler assertion verification / Admission Grant proof | Present | Present |

**Decision:** `KEEP_683` as the admission contract baseline. The optional Registry digest must remain in the canonical digest only when explicitly supplied and validated. A port must preserve canonical serialization and replay compatibility; do not silently make the optional field mandatory or omit it from Registry-bound requests.

### 7.3 TenantDirectory Signer assertion — key lifecycle and operation versioning

| Evidence | PR #603 | PR #683 |
|---|---|---|
| `tenant-directory-signer-assertion.js` blob | `6cd42bbadd826ea9a27e207ec9ce12cc8ec0e1ab` | `a450731c0e71225395cdd36a85b04c9408d08df0` |
| Assertion format | `tds1` only | `tds1` plus `tds2` for lease-renewal permit |
| Key policy | No active/verify-only key policy in inspected #603 verifier | Explicit active key and bounded verify-only overlap policy |
| Supported operations | Provision execution key; sign execution permit | Also lease-renewal signing and execution-key rewrap |
| Versioned claim schema | Single v1 claim set | Explicit v1/v2 field allowlists |

**Decision:** `KEEP_683` as the signer assertion baseline. Preserve the exact operation-specific version and key rotation/revocation policy. No compatibility downgrade to the single-key-ring #603 verifier.

### 7.4 Directory Signer worker — Registry admission reservation

| Evidence | PR #603 | PR #683 |
|---|---|---|
| `platform-admission-directory-signer/worker.js` blob | `1d708daba2287e3620cf76b382dfb742f07cd801` | `287ebe939c47097409b9a454880d37a19e0db81e` |
| Source size | 293 lines | 889 lines |
| Registry admission reservation assertion | Not present in inspected #603 worker | Imports Registry reservation assertion create/verify functions |
| Directory discovery and exact Registry scope binding | Not present in inspected #603 worker | Validates tenant, environment, operation, scheduler namespace, task, claim and reservation context |
| Environment authority | No equivalent Registry reservation issuance path | Explicit `TENANT_REGISTRY_ENVIRONMENT` fail-closed check |

**Decision:** `KEEP_683` for Registry reservation issuance and scope binding. Executor-only behavior, if any, must be identified by hunk-level review and must not remove Registry claim verification, reservation replay checks, or environment authority.

### 7.5 Protocol file — not yet semantically classified

The protocol blobs differ:
- common base: `948c59eb3a0136577fbf1d2f3d132457c320c34c`;
- PR #603: `9160e54354730249c63c2157b3e6d5878c9499d2`;
- PR #683: `fb7cb6b6ec64212dab8b5f3030fa6cdf54c22ea7`.

The comparator and canonical-ordering behavior is reviewed in §7.6; disposition is `NO_CHANGE` for that behavior only. Other protocol-file changes and all caller/cross-service compatibility remain `UNINSPECTED`. Canonical message ordering and idempotency must not be changed without explicit digest-compatibility tests.

## 8. Revised integration ruling after first inspection

The evidence changes the integration direction:

- PR #683 is the authoritative parent for Scheduler/Directory/Registry admission and the Ledger v31 lineage.
- PR #603 is not a suitable parent for the unified runtime because its Ledger readiness baseline is v24 and its inspected admission/signer files do not contain the Registry linkage/reservation capabilities now present in #683.
- The next work item is **not** to merge #603 into #683 wholesale. It is to identify Executor/Gateway-only capabilities in #603, map their call sites and authority requirements, then port only those capabilities into a new isolated candidate based on the exact current #683 parent.
- Before any code port, inspect the remaining shared runtime/test/config paths and run RED-first tests proving that the selected Executor capability composes with the #683 Registry-bound admission and Ledger v31 transaction model.
- Current dispositions: Ledger = `KEEP_683`; Admission contract = `KEEP_683`; Directory Signer assertion = `KEEP_683`; Directory Signer worker = `KEEP_683`; Protocol canonical comparator/order behavior = `NO_CHANGE` (per §7.6), while other protocol deltas and caller compatibility remain `UNINSPECTED`; all other unreviewed rows remain `UNINSPECTED`.

No runtime source, migration, Wrangler binding, secret, Main, Production, or staging resource was changed by this inspection.


### 7.6 Protocol canonicalization — semantic equivalence found

| Evidence | Common base | PR #603 | PR #683 |
|---|---|---|---|
| `orchestrator-protocol.js` blob | `948c59eb3a0136577fbf1d2f3d132457c320c34c` | `9160e54354730249c63c2157b3e6d5878c9499d2` | `fb7cb6b6ec64212dab8b5f3030fa6cdf54c22ea7` |
| Canonical comparator | Not exported | Exported; explicit if/return implementation | Exported; equivalent ternary implementation |
| Object-key sorting | Default sort | `sort(compareCanonicalStrings)` | `sort(compareCanonicalStrings)` |
| Regression test blob | — | `186c3a186798232f5c9e1d6a8911ff2c396d2556` | Same exact blob |

The two branch versions of `test/orchestrator-protocol-canonical-order.test.js` are byte-identical. They verify unsigned UTF-16 code-unit ordering, including astral/private-use/surrogate edge cases, and locale-independent canonical JSON property ordering.

**Decision:** `NO_CHANGE` for protocol behavior; retain the #683 copy as the selected canonical implementation. The comparator implementations are semantically equivalent. Do not port a second copy or alter canonical ordering; downstream digests and signatures depend on deterministic serialization. This resolves the protocol path at the source/test level, but does not yet verify all callers or all 41 paths.


## 9. Second atomic inspection — execution authorization and runtime composition

**Inspection completed:** 2026-12-17. Exact source blobs were fetched at PR #603 HEAD `8e1776aac0cf2fc9649f43b51614e304b355bfe2` and PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`. This section records source-level findings only; it does not claim deployment or approve a code port.

### 9.1 Execution Permit — retain the #683 verifier

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `ba3042b48d5e53468b1060ba8d945db2e98273d5` | `3b4b62b4473e6d5ad7d9fd13d12c5edb96e84aec` |
| Start Permit | Ed25519 verification, exact tenant/project/task/admission/membership/policy/lease claims | Same core Start Permit contract |
| Verify-only key lifecycle | Accepts `verify_only` with no mandatory expiry field | Requires `verifyOnlyUntil` and rejects when `verifyOnlyUntil <= nowMs` |
| Lease renewal permit | No `verifyLeaseRenewalPermit` implementation | Adds separate `lrp1` verifier bound to worker, lease owner/generation, task version/state, membership and renewal reservation |
| Claim consumption | Verifier is stateless; Ledger must atomically consume JTI/reservation with Lease mutation | Same invariant; richer renewal contract |

**Decision:** `KEEP_683` for the verifier. Porting the #603 copy would regress bounded key rotation and drop the Lease-renewal permit contract. The exact #683 source still requires the Ledger to consume permit JTI and reservation IDs in the same SQLite transaction as the Lease write; the stateless verifier alone is not replay protection.

### 9.2 Worker identity — retain #683 operation and canonical-claim model

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Blob | `5d01fb66f876ed44940a5cad737775c0a8183b85` | `838a05669ad607f9cc1bbc21f47f4d38af99423f` |
| Claim sorting | `localeCompare(..., "en")` in inspected claims validation | Explicit `compareClaimKeys` comparator |
| Lease-renewal reservation assertion | Not present | Present as a distinct operation with request digest and reservation identity |
| Registry operation outbox claim | Not present | Present with operation, outbox, attempt, environment, request and lease bounds |
| Taskless agent scope | Null task accepted only for `claimTask` | Also permits `issueMembershipAssertion` |

**Decision:** `KEEP_683`. Preserve its explicit canonical comparator and additional operation-specific claim schemas. Do not copy the #603 identity module wholesale or downgrade #683 claim validation.

### 9.3 Worker composition and Executor-only capability

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Worker blob | `4669acddee86127895b6db1bbdaf1dfbf1a8a2d7` | `d42fb8ab836db6611bb3006374db2303f5907034` |
| Executor route | Calls `handlePlatformExecutorRequest` before MCP routing | No corresponding Executor Gateway route in inspected Worker |
| TenantDirectory admin control | Not present in inspected Worker | Present |
| TenantRegistry route/config context | No Registry binding in inspected default config | TenantRegistry binding and environment markers appear in Staging config |
| Platform Executor Gateway module | `platform-executor-gateway.js` exists at #603 (`c92d17e1f5bfc24d63c27b8a446dd1dcfeae5617`) | File absent at exact #683 HEAD |
| Gateway tests | `test/platform-executor-gateway.test.js` exists (`070264aea7696310b3deedbceb9ea9a672aa0a94`) | File absent at exact #683 HEAD |

The #603 Gateway exposes claim, renew, release, state and transition endpoints. It delegates to Ledger Durable Object methods and mints worker assertions; it does not itself run an external workload. Its `VERIFYING` transition is explicitly rejected with `ARTIFACT_VERIFICATION_UNAVAILABLE` because manifest verification is not configured. Artifact reference shape and result digest validation are not artifact-content verification or proof of an external Task effect.

**Decision:** Keep the #683 Worker composition and Registry/Directory authority as the base. The only plausible Executor integration is a narrowly reviewed route/helper plus its tests and required bindings, not a bulk Worker or Ledger replacement. This remains a candidate direction, not an approved code port: the Gateway's complete dependency closure, tenant/claim fencing against the #683 Ledger, route authentication identity, Wrangler environment bindings, and all 41 shared paths still require review and RED-first tests.

### 9.4 Updated disposition after second inspection

- `orchestrator-execution-permit.js`: `KEEP_683`.
- `orchestrator-worker-identity.js`: `KEEP_683`.
- `worker.js`: retain #683 composition; Executor route is a candidate selected-hunk port only, pending dependency closure.
- `platform-executor-gateway.js` and its tests are #603-only paths, not shared-path rows; they are source-inspected but not yet approved for port.
- The #683 Wrangler config adds TenantRegistry and explicit environment markers in Staging; the default environment does not show the same Registry binding. Do not infer Production readiness from Staging-only configuration.
- No runtime source, schema, migration, Wrangler binding, secret, Main, Production, or staging resource was changed by this inspection.


### 9.5 Test and deployment-manifest evidence — scope the integration boundary

| Evidence | PR #603 | PR #683 | Interpretation |
|---|---|---|---|
| `wrangler.toml` blob | `651a01b89f65a86aa01fa93f37ea2953ff67c5e4` | `8d222e968bda6a7a2df2f3ec13a27bb6cc2c5d8f` | #683 adds `TENANT_REGISTRY` binding/export and explicit Registry/Directory environment markers in Staging; default environment still has no corresponding Registry binding/marker. |
| `package.json` blob | `27c4e8bf661c0234faa2c9ae849b071c7859de6e` | `a3aa528529b8225da4c189af26d6cfb5b2ad7dfe` | #603 check script includes `platform-executor-gateway.js` and its test; #683 package check/test set does not include that module/test. |
| Executor Gateway test | #603 only: `070264aea7696310b3deedbceb9ea9a672aa0a94` | Absent | No direct Gateway conformance test suite is carried into #683. |
| Worker Identity tests | Absent at inspected #603 head | #683 only: `0cc5adaf759053010176201a0dca1bc9eca432b1` | #683 has focused tests for the Registry outbox claim contract. |
| Lease renewal eligibility test | #603: `98b97a823cb2dc665ea277fb399c24d42b5aa5c5` (402 lines) | #683: `dc4941532980d4fccca590f3b5a673350156e48d` (635 lines) | #683 adds reservation-based renewal test paths; source presence is not a test-pass claim. |
| Directory execution-start test | #603: `d65d3561ec9118fb17e528f0ca8ff4e865226bf3` (729 lines) | #683: `a5a39e8c82394315c1ed5a805a28143778316910` (1,064 lines) | #683 includes explicit verify-only grace-window / rotation assertions. |
| Ledger readiness test | #603: `56a45723ec2fe8e981730d50b01790766af240a7` (79 lines) | #683: `44990ce3f08de3a99b709eaedddc25bd1fc10684` (313 lines) | #683 asserts Ledger schemaVersion 31 and additional required storage invariants; #603 baseline is the v24 lineage documented in §7.1. |

**Configuration constraint:** do not wire the Executor route into the default or Production environment based on Staging-only Registry configuration. First resolve the authoritative Registry environment, namespace, binding ownership, and exact service identity for each target environment. A missing default binding must fail closed; do not silently fall back to caller-supplied environment metadata.

**Test constraint:** the presence and size of test files do not establish that the exact combined candidate passed them. The future candidate must run its own exact-HEAD full test/check suite, including negative, replay, stale-generation, cross-tenant, concurrent renewal, rollback, and unavailable-verifier cases.


## 10. Critical migration-lineage collision — shared Ledger migration IDs are not globally unique

**Finding:** exact `orchestrator-ledger.js` blobs at PR #603 and PR #683 both define `orchestrator_schema_migrations(version INTEGER PRIMARY KEY, applied_at, description)`, but assign different semantic transformations to migration versions 21–24.

| Version | PR #603 meaning | PR #683 meaning |
|---:|---|---|
| 21 | Persist monotonic Platform Admission keyset trust state and immutable signer keyset version in Admission Receipts | Add partial tenant/project/expiry index for bounded expired-Lease reconciliation |
| 22 | Bind immutable Task fields to the original admitted Task snapshot | Persist immutable Task/commit/evidence-bound completion review requests |
| 23 | Persist bounded Task `agentRound` independently | Add distinct receiver-side completion Reviewer Lease |
| 24 | One-time purge of Claim Candidates whose Tasks are no longer claimable | Persist immutable signed completion review receipts |

Both branches use the same integer primary-key namespace. The #603 v24 migration explicitly returns early when any row with version 24 already exists, before running its one-time stale-Candidate purge. Therefore, a database carrying the #683 v24 marker can cause that #603 cleanup to be skipped if the #603 lineage is later applied. Conversely, when the #683 DDL is applied to a database already carrying #603 version 24, its review-receipt DDL is created idempotently, but the migration ledger cannot accurately record both meanings under the same version key. Versions 21–23 also produce misleading migration descriptions even where their DDL is re-checked or applied idempotently.

The #603 tenant-scope migration test includes the dedicated v24 stale-Candidate purge scenario (`4e5c255a92b4f2dae150fb6a06fb022732ce8b89`); the corresponding #683 test file (`e4a7a9c414d02a8a9a1667e2e44a47476b965758`) no longer includes that scenario. This is a test-coverage difference, not by itself proof that live data is affected.

**Severity:** integration and upgrade-path blocker. The exact deployed Durable Object database lineage and existing migration marker contents have not been independently established; do not claim a live incident or data loss.

**Required atomic remediation before any runtime integration or deployment:**
1. Freeze a migration inventory from the exact selected parent and every potentially deployed schema lineage; include version, immutable migration identity, SQL effects, data backfill/purge effects, preconditions, postconditions and rollback/recovery strategy.
2. Replace branch-local numeric assumptions with a collision-free canonical migration identity scheme (or a strictly renumbered, reviewed linear migration sequence) before composing histories. Never silently reinterpret existing version rows or rewrite their descriptions.
3. Add RED-first cross-lineage upgrade tests with pre-existing #603 v21/v22/v23/v24 markers and #683 v21/v22/v23/v24 markers, including stale Candidate fixtures and immutable completion-review tables/receipts.
4. Prove the upgrade is idempotent on second boot, preserves valid tenant/project rows, does not delete claimable Candidates, purges or quarantines only ineligible Candidates, and fails closed on unknown/ambiguous migration identity.
5. Establish the actual deployed database lineage read-only before selecting any production migration path. If provenance cannot be established, classify it `UNKNOWN` and block migration/deployment.

**Decision:** keep #683 as the source-authority candidate for Registry-bound Ledger semantics, but do not approve its migration chain for cross-lineage deployment until the migration-ID collision and missing v24 regression are resolved. No runtime source, database, migration marker, Main, Production or staging resource was changed by this audit.


## 11. Third atomic inspection — high-risk Ledger and Directory test-contract deltas

**Inspection date:** 2026-12-17.  
**Exact source baselines:** PR #603 HEAD `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**Scope:** read-only exact-blob comparison of eight shared test/fixture paths. This section records source and test-inventory evidence only. It does not claim that either branch's tests passed, that a behavior is absent from all other test files, or that a code port is approved.

| Shared path | #603 blob / size | #683 blob / size | Observed delta | Current disposition |
|---|---|---|---|---|
| `cloudflare-test/orchestrator-ledger-admission.test.js` | `db9be6da5f0b322b09049ef63f6f7c4ccb75568a` / 48,882 chars | `c0cb014460e6593610dcdad5982c9edc0e847b51` / 73,022 chars | 22 vs 37 top-level `it()` cases. #683 adds Registry-linkage digest binding/downgrade, durable keyset high-water, concurrent identical admission serialization, proof matching, and SQLite immutability/readiness cases. #603 has distinct cases for immutable Task drift on idempotent replay, revoked signer-key rejection before mutation, verify-only Grant grace-window boundaries, keyset rollback/fingerprint substitution, and uncertain-admission reconciliation requiring matching Task/Receipt/Outbox. | Do not transplant either test file wholesale. Keep #683 Registry-bound baseline; explicitly port/rewrite the #603-only security assertions against the #683 grant/keyset/Registry contract after checking whether equivalent coverage exists elsewhere. |
| `cloudflare-test/orchestrator-ledger-claim-candidate-lease-lifecycle.test.js` | `4805b2b608782a4aec4197ed9a08bb73df464214` / 11,932 chars | `b47cdce13e0d2c7608898c838d1018652bd88432` / 12,979 chars | Both files expose six top-level test names in common. Imports and fixture construction differ (#603 uses a lease fixture; #683 uses the shared admission helper and worker identity assertion). Equal test titles do not prove equal fixture semantics or assertions. | UNINSPECTED pending body-level assertion and helper-contract comparison. |
| `cloudflare-test/orchestrator-ledger-clock-highwater.test.js` | `9ff2c0dfce280bac88968a89f96f5e311dddd381` / 14,518 chars | `5fbca50a2c2880b9c7a788dd5809ba9e2b380e50` / 14,909 chars | Eight top-level test names on each side; seven names match exactly. The schema assertion title changes from a hard-coded v16 to “current schema version.” This inventory alone does not establish equivalent clock persistence, monotonicity, eviction, or rollback assertions. | UNINSPECTED pending body-level assertion comparison. |
| `cloudflare-test/orchestrator-ledger-execution-start.test.js` | `b4f9e90498794b2a3cd2bb1753c07531b08a5f67` / 82,103 chars | `daab68161ec3d6d0ba00177b890e80d756d2b3cf` / 54,911 chars | 29 vs 14 top-level `it()` cases. #603 contains distinct tests for immutable Task-field drift, Executor reassignment drift, independently persisted `agentRound`, fail-closed `VERIFYING` Lease/discovery behavior, and Admission Receipt integrity before commit. #683 retains the shared signed Directory Start Permit, atomic first Lease, lost-ack retry, rollback, stale-reservation fencing, concurrent claim replay and pre-v17 fencing cases. Exact-string checks found `agentRound` and `VERIFYING` in both Ledger source blobs, but the listed #603 regression tests are not present in this #683 test file. | Keep #683 as the Registry-bound source/runtime baseline. Treat the #603-only assertions as mandatory candidate regression requirements; search all #683 test paths and adapt them to v31 before concluding coverage is missing or porting tests. |
| `cloudflare-test/orchestrator-ledger-idempotency-scope.test.js` | `c692a162490cf08d35dd3a2c3fb1dbd8577efdb5` / 12,269 chars | `738af2e8603382e352ac6c182013fae05fda290e` / 12,186 chars | Four top-level test names on each side. Imports and helper ordering differ; matching names do not prove matching cross-tenant, replay, and scope assertions. | UNINSPECTED pending body-level assertion and helper-contract comparison. |
| `cloudflare-test/orchestrator-ledger-lease-renewal-eligibility.test.js` | `98b97a823cb2dc665ea277fb399c24d42b5aa5c5` / 15,593 chars | `dc4941532980d4fccca590f3b5a673350156e48d` / 25,002 chars | 8 vs 10 top-level cases. #683 adds one-time consumption/replay of Directory-signed renewal Permit, reserve-first renewal after revocation/fence projection, and rejection after committed membership revocation. #603 has an explicit exact Lease-expiry boundary case not present by title in #683. | Prefer #683 permit/reservation contract; preserve the #603 exact-expiry boundary as a required regression assertion, after verifying whether another #683 test covers it. |
| `cloudflare-test/task-admission-test-helper.js` | `7a781832c6410048ce258947e99a3b5653696e29` / 10,367 chars | `65145f36d48218ed4ea320404792db85d177e887` / 13,214 chars | Fixture blobs differ; #683 imports canonical JSON support and uses the Registry-aware admission helper contract. No behavior disposition is made from import/size evidence alone. | UNINSPECTED pending exported-helper, proof-shape, digest, and fixture-authority comparison. |
| `cloudflare-test/tenant-directory-execution-start.test.js` | `d65d3561ec9118fb17e528f0ca8ff4e865226bf3` / 31,123 chars | `a5a39e8c82394315c1ed5a805a28143778316910` / 45,793 chars | 10 vs 13 top-level cases. #683 adds malformed tenant execution-key envelope rejection, idempotent Ed25519 key rotation with bounded verify-only retention, and resumable tenant-envelope rewrap completion. | Retain #683's stronger key lifecycle cases; verify all #603 execution-start and revocation assertions remain compatible before finalizing this row. |

### 11.1 Source-level cross-checks and limits

- Exact Ledger source blobs: #603 `47b94988bd86515ea5f1caf6bf4db6739a689078`; #683 `07ec71bafba419826dc1a02163016538e85532f5`. Both contain `agentRound`, `VERIFYING`, and TenantDirectory-related logic; #683 additionally contains the Lease-renewal Permit implementation. This does not establish test coverage or runtime deployment.
- The #603 execution-start test's additional assertions are not found in the #683 version of that same test file. They may exist in other #683 test files; that repository-wide test-path search is still required before classifying them as coverage gaps.
- Test case counts and names are inventory evidence, not proof of assertions' strength, execution, or pass status.
- The eight paths above are only eight of the 41 shared paths. The 14 direct #603/#683 shared-path hunk inventory is a separate scope and must not be conflated with the 41-path cross-branch matrix.
- No tests were run by this read-only source inspection. No runtime source, schema, migration, Wrangler binding, secret, Main, Production, or staging resource was changed.


## 12. Fourth atomic inspection — Scheduler intent queue evidence and deployment bindings

**Inspection date:** 2026-12-17.  
**Exact source baselines:** PR #603 HEAD `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**Scope:** read-only exact-blob comparison of Scheduler worker, intent-queue tests, main connector Worker and deployment manifests.

### 12.1 Scheduler completion evidence contract

- Scheduler worker #603 blob: `a7450221bebc22707f9b1d86877bf06663f9859f` (42,214 characters).
- Scheduler worker #683 blob: `a1a0f81492fb0b70fa69e59700f60d1cbdc4f758` (59,711 characters).
- #683 adds exported `validateAdmissionCompletionEvidence(result)`. It rejects non-record values, unsupported `evidenceVersion`, malformed Task/Tenant/Project/Admission IDs, non-SHA256 Admission Receipt or Outbox digests, non-boolean `created`/`replay`, and the invalid case where both booleans are equal. It then returns the validated result.
- The #683 queue schema includes `admission_receipt_digest` and `outbox_event_digest` columns and a trigger guarding updates to completed evidence fields. This is a material evidence-integrity addition, but the source excerpt alone does not establish every caller validates before terminal queue mutation or that all trigger/readiness failure modes are tested.
- #683's Worker composition references additional deployment-owned bindings including `ORCHESTRATOR_LEDGER`, `TENANT_DIRECTORY`, Directory control configuration, and Directory admin assertion keys. Do not treat caller-supplied tenant/environment metadata as a substitute for these authorities.

### 12.2 Intent-queue test inventory delta

| Evidence | PR #603 | PR #683 |
|---|---|---|
| Exact test blob | `063a35ad7219ebeca8a268915449337322650d93` | `c56d37a8d7276a8d2fbfb6cc033d8aeb4876b46b` |
| File size | 29,505 characters | 15,636 characters |
| Top-level `it()` cases | 17 | 10 |
| Distinct case inventory | Expired-lease processing/reconciliation writes; expired processing intent with persisted Grant; active-intent and retained-record quotas; tenant quota across multiple projects; final-slot concurrent admissions; UNKNOWN quarantine preserving replay identity/evidence; UNKNOWN reconciliation only with lease-fenced, identity-matched positive Ledger evidence | One distinct case explicitly blocks an expired lease at the attempt budget and clears stale admission proofs |

The #683 worker's new immutable completion-evidence contract is a positive source-level change. However, the #603-only queue test inventory includes important resource-bound, expiry-fencing, concurrency, and UNKNOWN reconciliation assertions not represented by matching top-level test names in this #683 test file. Do not infer the underlying behavior is absent from every #683 test; search the complete #683 test set and compare assertion bodies before assigning a final disposition.

**Required candidate regression set:** preserve or rewrite the #603 quota, retained-history, last-slot concurrency, expiry-before-reclaim, persisted-Grant quarantine, and positive identity-matched UNKNOWN reconciliation tests against the #683 evidence schema. Tests must prove no terminal-history deletion, no lease-expired writes, no false COMPLETE from caller-supplied evidence, and no UNKNOWN-to-COMPLETE transition without matching immutable Ledger evidence.

### 12.3 Deployment-manifest comparison

- Scheduler Wrangler manifest is byte-identical on both heads: blob `628ba21f03b3c77b411b7a3daa3f5209aca19a00`. Matrix row 25 is now `NO_CHANGE`.
- Admission Signer Wrangler manifest is byte-identical on both heads: blob `1193dabead270338d064038503ba0a6bccd277f4`. Matrix row 29 is now `NO_CHANGE`.
- The main connector Wrangler manifest differs: #603 blob `651a01b89f65a86aa01fa93f37ea2953ff67c5e4`; #683 blob `8d222e968bda6a7a2df2f3ec13a27bb6cc2c5d8f`. The #683 manifest declares Ledger and TenantDirectory bindings in its root/default configuration, while the TenantRegistry Durable Object binding and Registry environment marker are present in the Staging environment section. This is not evidence that the default/Production environment has Registry authority.
- Directory Signer Wrangler config was not part of this comparison; do not confuse it with the Platform Admission Signer config.

### 12.4 Disposition and limits

- Scheduler Worker implementation: `UNINSPECTED` pending call-graph review of evidence validation, queue completion transitions, retry/reconciliation, and Ledger RPC authority.
- Scheduler intent-queue test file: `UNINSPECTED` pending full assertion-level comparison and cross-file coverage search.
- Scheduler Wrangler and Platform Admission Signer Wrangler: `NO_CHANGE` based on identical exact blob SHAs.
- Main connector Wrangler: remains `UNINSPECTED` for full environment/binding ownership and default-vs-Staging compatibility.
- No tests were run by this read-only source inspection. No runtime source, schema, migration, Wrangler binding, secret, Main, Production, or staging resource was changed.


## 13. Fifth atomic inspection — Gitleaks allowlist and full-history completeness contract

**Inspection date:** 2026-12-17.  
**Exact comparison baseline:** PR #603 HEAD `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`. The current PR #715 HEAD was separately read at `4c6bd95879536507524e4081cba90f0279f0f26c`.

### 13.1 Allowlist inventory delta

| Evidence | PR #603 | PR #683 | Current PR #715 HEAD |
|---|---:|---:|---:|
| `.gitleaks.toml` blob | `fc7486f957bd926712385675c3d6c4d3d082a76c` | `9a28c2e6ba27e362817b9726706cf1a1a9872b65` | `05612962b2f10475894ae6ea89fd5b0b707f4d4a` |
| Allowlist blocks | 38 | 44 | 45 |
| Validator expected count | 38 | 44 | 45 |

The six #683 additions are each constrained by an exact commit SHA, exact repository path, and exact line regex. Their descriptions cover: a historical Backend blob identifier in a project-state document; a historical signer source-code identifier; two historical synthetic Gitleaks test fixtures; and two scheduler idempotency test literals. No newly added block in this six-entry delta is a global/unscoped allowlist. This establishes narrow syntactic scope only; it does not prove that each exception is necessary or that the underlying finding is harmless in every context.

The #603 and #683 `test_gitleaks_allowlist_integrity.py` files have the same 15 top-level test names; the observed content delta is the expected block count changing from 38 to 44. The current PR #715 HEAD has 45 allowlist blocks and validator expected count 45. The allowlist-integrity suite includes adversarial scope mutation, global/unscoped exception rejection, exact extracted-fixture matching, and line-exact historical exception checks.

### 13.2 Full-history scan orchestration regression inventory

| Evidence | PR #603 | PR #683 | Current PR #715 HEAD |
|---|---:|---:|---:|
| Test file blob | `5f84489ccc0d6a3942d897d82e1ca9ae2fb1d840` | `da38b53feb3a7e086bc5f207aaec6a97ac120a43` | `bef1bcd4214c73ff8f77e5ea0a0ff4ab8f316995` |
| Top-level test methods | 17 | 10 | 10 |

The #603 version contains seven completeness/preflight tests not present by name in the #683 or current #715 version:
- Gitleaks semantics preflight must stop before history scanning on failure;
- coverage-parity failure must stop before allowlist validation;
- accept only the exact eligible non-merge commit count;
- reject a scan count omitting scannable commits;
- reject missing/ambiguous scanned-count evidence;
- reject zero commits scanned;
- bound the number of Git processes used for history enumeration.

The #683 version changes the necessity fixture contract from exactly 21 to exactly 27 full-coordinate exceptions and removes those completeness/preflight tests. Current PR #715 changes the necessity contract to exactly 28 exceptions but still has the same 10 top-level orchestration tests and no coverage-parity or scanned-commit-count tests. Therefore the test-inventory gap persists at the current PR #715 HEAD; it is not merely an old #683 snapshot issue.

### 13.3 Exact-head scan interpretation

Current PR #715 Full History Secret Scan run `49994368898` succeeded on exact HEAD `4c6bd95879536507524e4081cba90f0279f0f26c`. Its log reports 10,255 reachable commits, 238 merges, 237 eligible two-parent merges, merge-resolution coverage 238/238 with unsupported=0 and unscanned=0, and Gitleaks v8.30.1 scanning 9,910 commits (~33.27 MB) with no leaks.

The raw difference between 10,255 reachable commits minus 238 merges (10,017 non-merge commits) and 9,910 Gitleaks-scanned commits is 107. This arithmetic is an observed discrepancy, **not yet proof of omitted scannable commits**: exact Gitleaks commit-enumeration semantics and any intentionally excluded empty/non-scannable commits have not been independently reconciled. The current scan's successful exit and merge-resolution coverage do not resolve this separate count-parity question.

The scan log explicitly reports `NECESSITY_NOT_RUN: UNKNOWN`; the independent full-coordinate oracle and reviewed 16-scan legacy matrix are absent. Do not describe the allowlist as necessary, minimal, or fully justified. A clean baseline is not an allowlist-necessity proof.

### 13.4 Required security repair gate

Before claiming full-history completeness:
1. Restore or replace RED-first tests for Gitleaks semantics preflight, exact eligible commit count, missing/ambiguous/zero count rejection, bounded history enumeration, and coverage-parity failure.
2. Define the exact eligible-commit universe from the complete fetched-ref/reachable-object snapshot and prove how Gitleaks v8.30.1 enumerates commits for this repository. Reconcile the observed 107-count difference with per-commit evidence; do not waive it by assumption.
3. Keep merge-resolution coverage as a separate dimension. A 238/238 merge-resolution pass cannot substitute for proving the non-merge commit inventory was scanned.
4. Implement the independent full-coordinate oracle and reviewed 16-scan legacy matrix before any allowlist-necessity PASS.
5. Re-run the exact-head suite and full-history scan after any repair; bind results to the exact resulting SHA.

### 13.5 Disposition and limits

- `.gitleaks.toml`: additions are exact-coordinate scoped, but necessity remains UNKNOWN; row 1 stays UNINSPECTED pending the complete per-entry source/scan review.
- `security/tests/test_full_history_scan_orchestration.py`: material completeness-test inventory regression; row 39 remains UNINSPECTED pending restoration/replacement and exact-head test execution.
- `security/tests/test_gitleaks_allowlist_integrity.py`: scope tests are present, but full behavioral equivalence is not proven solely by matching names; row 40 remains UNINSPECTED.
- `security/validate_gitleaks_allowlists.py`: 24 function names are unchanged across #603/#683, with six new exact-coordinate source entries and expected count 38→44; current PR #715 has count 45. Row 41 remains UNINSPECTED pending body-level validator comparison and oracle verification.
- No tests were run by this read-only comparison. No runtime source, schema, migration, Wrangler binding, secret, Main, Production, or staging resource was changed.

## 14. Fifth atomic inspection — claim/lease lifecycle, idempotency scope, and clock high-water test contracts

**Inspection date:** 2026-12-17.  
**Exact source baselines:** PR #603 HEAD `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**Scope:** exact-blob comparison of three additional shared test paths. This inspection compared test inventories and selected assertion markers; it did not execute tests and does not approve a runtime port.

### 14.1 Claim Candidate / Lease lifecycle

- #603 blob: `4805b2b608782a4aec4197ed9a08bb73df464214` (11,932 characters).
- #683 blob: `b47cdce13e0d2c7608898c838d1018652bd88432` (12,979 characters).
- Both contain the same five top-level test cases: Candidate removal/renewal/release restoration; concurrent claim serialization; expired worker-owned Lease requiring reconciliation; bounded missing-Candidate repair; and atomic rollback when Candidate restoration aborts.
- Both include assertions for exactly one concurrent lease generation, `RECONCILIATION_REQUIRED`, `LEASE_FENCE_MISMATCH`, and rollback of Lease release.
- #683 uses the shared Registry-aware admission helper and adds explicit idempotency/agentRound-related fixture references; #603 uses the Lease fixture helper. Therefore matching test names and principal assertion markers do not prove identical fixture authority or full semantic equivalence.
- **Disposition:** `UNINSPECTED` pending helper-contract and assertion-by-assertion comparison, including Directory reservation and Ledger v31 proof consumption.

### 14.2 Idempotency scope

- #603 blob: `c692a162490cf08d35dd3a2c3fb1dbd8577efdb5` (12,269 characters).
- #683 blob: `738af2e8603382e352ac6c182013fae05fda290e` (12,186 characters).
- Both contain the same three top-level test cases: reuse of the same caller idempotency key across different tenant/project scopes; one-time injective v8 task/outbox namespace backfill; and rejection when a key is reused for a different Task ID inside the same tenant/project scope.
- Both files have matching observed counts for tenant/project scope and idempotency/replay markers. This is inventory-level corroboration only; it is not proof that every assertion and setup path is identical.
- **Disposition:** `UNINSPECTED` pending assertion-level diff, especially tenant/project namespace derivation, outbox uniqueness, migration replay, and collision rollback.

### 14.3 Clock high-water

- #603 blob: `9ff2c0dfce280bac88968a89f96f5e311dddd381` (14,518 characters).
- #683 blob: `5fbca50a2c2880b9c7a788dd5809ba9e2b380e50` (14,909 characters).
- Both contain six top-level cases covering consumed-JTI replay after retention pruning and clock rollback; issuer-scoped retention; tolerated skew/high-water time; invalid Owner assertion not advancing the Owner clock; and exact five-second issue/expiry skew boundaries.
- The only observed test-title change is the schema assertion: #603 hard-codes schema version 16, while #683 asks for the current schema version and asserts 31. Both still assert the issuer clock table.
- Both retain explicit persisted high-water checks and rollback/replay rejection markers.
- **Disposition:** `UNINSPECTED` pending body-level comparison of issuer isolation, pruning semantics, accepted skew, and rollback transaction boundaries. The schema-title update alone is not sufficient for `NO_CHANGE`.

### 14.4 Limits and next action

- These three files add bounded evidence for test inventory continuity; they do not close the corresponding 41-path rows.
- No test execution result is claimed. No source/runtime/config/schema/migration, secret, binding, Main, Production, or staging resource was changed.
- Next required review is assertion-level comparison of the three files and their fixture/helper dependencies, followed by the remaining Ledger admission and Scheduler queue tests. Any missing #603-only regression must be rewritten against #683's v31/Registry-bound contract rather than copied wholesale.


## 15. Sixth atomic inspection — Directory Signer, Admission Signer, and package/test configuration

**Inspection date:** 2026-12-17.  
**Exact baselines:** PR #603 `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 `8440c484f0e7f3ed599561228c6209e50be4477d`. All eight paths were fetched at both exact commits. This section is source-diff evidence, not execution evidence.

### 15.1 Exact blob inventory

| Path | #603 blob | #683 blob | #603 / #683 size |
|---|---|---|---:|
| `package.json` | `27c4e8bf661c0234faa2c9ae849b071c7859de6e` | `a3aa528529b8225da4c189af26d6cfb5b2ad7dfe` | 3,817 / 4,405 chars |
| Directory Signer `worker.js` | `1d708daba2287e3620cf76b382dfb742f07cd801` | `287ebe939c47097409b9a454880d37a19e0db81e` | 12,948 / 48,873 |
| Directory Signer `wrangler.toml` | `f62b583d94304fc22bf4ac9f4b8b104bf15e4b6e` | `9cf2d5af2c23c55fb352a38dbe134af38c1c2181` | 480 / 673 |
| Scheduler `vitest.config.js` | `8ff83639a41ec4cd9e4fe012201a9190ec23e9ea` | same | 414 / 414 |
| Scheduler `wrangler.test.toml` | `e1830eb5fb6e6949ae3d29fff2dc0e01a1f878a9` | same | 287 / 287 |
| Admission Signer issuance Registry test | `0ce83359c626bb0c22c04c8b4c0e410b5e09e357` | `1924a3412c0f8dd00e2d4f6a2c74b9f163600bd8` | 8,130 / 11,229 |
| Admission Signer `vitest.config.js` | `c9f161b0b87cc8b232ff390dd614b51070985f73` | same | 403 / 403 |
| Admission Signer `worker.js` | `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5` | `0a029a0180770889664f06009cb629ed8e29b5c2` | 26,904 / 26,354 |

### 15.2 Directory Signer

- #683 imports shared bounded JSON/error/base64 helpers, canonical digest utilities, and Registry reservation assertion create/verify functions rather than maintaining local copies.
- It binds the signed Directory receipt's expiry to the Registry claim-lease expiry and rejects an already-expired Registry claim before receipt issuance.
- It permits an optional validated Registry linkage digest while retaining the strict expected-field contract.
- It adds bounded verify-only key grace policy and validates keyset version/material before signing.
- Its deployment manifest adds `TENANT_REGISTRY` Durable Object binding and `TENANT_REGISTRY_ENVIRONMENT = "staging"` only inside `[env.staging.vars]`. No equivalent Registry binding was observed in the default configuration. Therefore staging-specific Registry support is not proof of default/Production readiness.

**Disposition:** retain the #683 Directory Signer implementation as the candidate baseline; do not transplant the #603 local utility implementation. Before runtime integration, inspect every route and Registry RPC caller, exact reservation consume transaction, failure mapping, and all deployment environments. The source delta is substantial; this is not a passing test result.

### 15.3 Admission Signer

- #683 reuses shared common JSON/digest helpers and canonical protocol code.
- It validates optional Registry linkage digest shape.
- It asks the Registry to observe signer keyset versions/fingerprints before issuance and fails closed if that trusted state cannot be accepted.
- On idempotent retry, #683 requires equality of Admission ID, Scheduler JTI and Directory JTI, not Admission ID alone.
- The issuance Registry test grows from seven to ten top-level cases. New cases reject changed Scheduler/Directory proof identity on retry, reject cross-scope reuse of each proof JTI and Admission ID, and linearize concurrent cross-scope reuse.
- Existing atomic persistence of idempotency and all three replay fences, concurrent duplicate issuance, monotonic keyset versioning, stale snapshot rejection and malformed-record atomicity remain represented by matching test names.

**Disposition:** keep #683's Admission Signer and Registry-bound replay/keyset contract. Preserve the #603 expiry-boundary regression assertion if a complete cross-file search does not find an equivalent test. Do not treat matching test titles as assertion equivalence.

### 15.4 Package and test configuration

- #683 package `check` script expands syntax checks to TenantRegistry and Registry permit modules/tests and includes dry-run invocations for the Directory Signer, Scheduler, Admission Signer and connector configurations.
- The script text is not execution evidence; no npm install, package audit, Vitest run, Wrangler dry-run, or deployment was executed in this inspection.
- Scheduler Vitest config, Scheduler test Wrangler config, and Admission Signer Vitest config are exact-blob identical. Matrix rows 22, 24 and 27 are now `NO_CHANGE`.
- Directory Signer Wrangler config differs and is staging-only for the Registry binding. This is a material environment-boundary caveat, not a deployment authorization.

### 15.5 Updated disposition and safety boundary

- Matrix rows 18, 20, 21, 23, 26 and 28 now carry evidence-bounded dispositions; rows 22, 24 and 27 are exact-blob `NO_CHANGE`.
- The previously recorded row dispositions remain subject to their stated cross-file and runtime proof conditions.
- No tests or dry-runs were executed in this read-only comparison. No runtime source, schema, migration, Wrangler binding, secret, Main, Production, or staging resource was changed. No merge or deployment occurred.


## 16. Seventh atomic inspection — top-level integration tests and environment composition

**Inspection date:** 2026-12-17.  
**Exact baselines:** PR #603 `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 `8440c484f0e7f3ed599561228c6209e50be4477d`. Seven additional shared paths were fetched at both commits. No test execution was performed.

### 16.1 Exact blob and test inventory

| Path | #603 blob | #683 blob | Test inventory / observed delta |
|---|---|---|---|
| `test/cloudflare-workers-stub.js` | `ea9d2f02a4a10b536b0469f4ff76a9dc40327f75` | `449340e04bd3d78d9308e7f1f40fe832ede757b1` | 205 vs 206 chars. Same WorkerEntrypoint and DurableObject constructors and assignments; only declaration order/blank line differs. |
| `test/orchestrator-admission.test.js` | `5590ef6caa0bac48eecf17173e2f637493824b1d` | `74e2d0545eb13cc30220dec6c3cbd303de160d20` | 11 vs 10 cases. #603-only: cryptographically binds Platform Admission Grant to Signer keyset version. #683 fixture import is redirected to canonical cloudflare-test fixture path. |
| `test/platform-admission-directory-signer.test.js` | `0b3f0d22dafb9300fa5ad407f4a6de5fc5df61f6` | `ba00a2a9c42eb7e546f194519181d511bfbc7498` | 5 vs 7 cases. #683 adds rejection of Registry linkage fields in base authorize contract and fail-closed malformed revoked-key status. |
| `test/platform-admission-scheduler.test.js` | `1097c4d5209dc49678006e5c1d4f7c1c9d65d9e2` | `f6190c2825934f4b2abaabfac83fe172b474a9a2` | 14 vs 12 cases. #603-only inventory includes expired Grant → UNKNOWN reconciliation, proof persistence before downstream failure and lease release, oversized streamed intake cancellation, UNKNOWN resolution only on positive COMMITTED evidence, fail-closed outcome mapping, Ledger-read failure mapping, and UNKNOWN on createTask failure. #683-only inventory adds Registry/Directory/Grant/Ledger linkage digest, missing immutable Receipt rejection, lost-response proof reuse, expiry retry only before durable Signer attempt, and malformed verify-only/revoked key metadata rejection. |
| `test/platform-admission-signer.test.js` | `d09bf01305fa8b4c280163d7ee4109e4e99eab34` | `deed40ae982413ab40674bda7ed974d427028a8d` | 9 vs 12 cases. #683 adds Registry linkage digest propagation into Directory proof/Grant, substituted digest rejection before issuance, and invalid proof must not advance durable keyset high-water. |
| `test/worker.test.js` | `054208f70d4091c290a81480a8a01cf7ff12c9fd` | `a920aff5d3129a4c103a1baa9d96e52ac5c2eb53` | 134 vs 135 cases. #683 adds an explicit six declared tools assertion; the task_submit contract assertion changes wording from “enqueues” to “sends” a canonical RECEIVED task through private HMAC intake. Do not infer this makes task_submit an execution endpoint. |
| `wrangler.toml` | `651a01b89f65a86aa01fa93f37ea2953ff67c5e4` | `8d222e968bda6a7a2df2f3ec13a27bb6cc2c5d8f` | #683 adds TenantRegistry binding/export and `TENANT_REGISTRY_ENVIRONMENT` / `TENANT_DIRECTORY_ENVIRONMENT` markers in Staging. The default/root config has no TenantRegistry binding/export in this inspected file. |

### 16.2 Integration conclusions

1. **Keep #683's Registry-linked proof chain.** The added digest must remain consistent across Registry claim, Directory reservation/receipt, Admission Grant, and Ledger admission. The corresponding tests are meaningful positive evidence of intended binding, but have not been executed here.
2. **Preserve #603's independent reconciliation/failure regressions.** The Scheduler top-level suite in #683 does not contain several #603-only UNKNOWN, COMMITTED-evidence, oversized-body, and failure-mapping cases by test title. Search all #683 test paths and compare assertion bodies before declaring any behavior absent; if absent, rewrite these cases against the Registry-linked #683 contract.
3. **Preserve signer keyset-version binding.** The #603-only orchestrator-admission test is a regression requirement unless an equivalent exact assertion exists elsewhere in #683. The newer #683 signer tests add Registry linkage and high-water atomicity, but those do not automatically prove grant verification binds the exact signer keyset version.
4. **Do not elevate `task_submit`.** The worker test wording and schema continue to describe canonical RECEIVED intake through private HMAC. Admission-only remains distinct from Task execution and terminal effect evidence.
5. **Environment authority is incomplete.** The inspected main Wrangler file adds TenantRegistry only under Staging. The root/default configuration has Ledger and TenantDirectory bindings but no TenantRegistry binding. This is a hard environment-composition gap for any default/Production path that requires Registry authority; no environment change is authorized.

### 16.3 Final matrix state for this inspection tranche

- Row 30: `NO_CHANGE` based on constructor-equivalent exact source.
- Rows 31, 34, 36 and 38: `PARTIAL_REVIEW` with explicit preserved-regression or environment caveats.
- Rows 33 and 35: `KEEP_683` candidate baseline with added tests.
- Rows 39–41: `PARTIAL_REVIEW`; full-history scan completeness and allowlist necessity remain unresolved.
- No tests, npm commands, Wrangler dry-runs, migrations, deployment, or live environment mutations were executed. No runtime source, schema, secret, Main, Production, or staging resource was changed.


## 17. Eighth atomic inspection — Task Admission test helper and VERIFYING fixture boundary

**Inspection date:** 2026-12-17.  
**Exact baselines:** PR #603 `8e1776aac0cf2fc9649f43b51614e304b355bfe2`; PR #683 `8440c484f0e7f3ed599561228c6209e50be4477d`.

### 17.1 Exact helper blobs

- #603: `7a781832c6410048ce258947e99a3b5653696e29` (10,367 chars).
- #683: `65145f36d48218ed4ea320404792db85d177e887` (13,214 chars).

### 17.2 Material contract changes

- #683 moves the canonical proof-fixture import to `cloudflare-test/platform-admission-proof-fixture.js` and uses canonical protocol serialization.
- The ephemeral Ed25519 test issuer is cached per worker isolate and publishes the public verification JWK with an explicit keyset policy/version, avoiding per-call key churn that would conflict with durable high-water state.
- The Task fixture now explicitly requires both Scheduler Assertion and Directory Receipt proof bytes, either supplied by the test or generated through the canonical proof fixture. It fixes `Date.now` only within a try/finally boundary and restores the original clock even when fixture creation fails.
- #683 adds `seedVerifyingTaskForReviewTest`, a test-only fixture that may seed VERIFYING only from the exact RUNNING Task with matching Task/Tenant/Project/Executor scope. It uses a synchronous storage transaction, version-checked update, and exact persisted read-back. The helper's comments explicitly model a state after an external authoritative Artifact Verifier accepted the immutable artifact set.
- This fixture is not production proof and must never be imported by runtime code. Its purpose is to construct a narrowly guarded post-verification test state; negative tests must continue proving that production RUNNING → VERIFYING is rejected without authoritative verifier evidence.

### 17.3 Disposition

- Matrix row 10 is now `KEEP_683` as the canonical test helper, subject to a repository-wide import-boundary assertion that production modules do not import test fixtures.
- All 41 matrix rows now have an explicit disposition; there are no remaining `UNINSPECTED` rows. This does **not** mean all 41 are fully verified: 19 remain `PARTIAL_REVIEW` with specific cross-file or runtime proof conditions.
- No tests were run. No runtime source, schema, migration, Wrangler binding, secret, Main, Production, or staging resource was changed. No merge or deployment occurred.


## 18. Ninth atomic inspection — Runtime fixture boundary, signer-keyset regression, and Registry reservation transaction

**Inspection date:** 2026-12-17.  
**Exact source baseline:** PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`. This is source inspection only; no tests were executed.

### 18.1 Test-fixture import boundary

The following six production/runtime modules were fetched at the exact #683 baseline and inspected for imports/references to `cloudflare-test`, `platform-admission-proof-fixture`, and `seedVerifyingTaskForReviewTest`:

- `cloud-engineering-connector/worker.js`
- `cloud-engineering-connector/platform-admission-scheduler/worker.js`
- `cloud-engineering-connector/platform-admission-directory-signer/worker.js`
- `cloud-engineering-connector/platform-admission-signer/worker.js`
- `cloud-engineering-connector/tenant-registry.js`
- `cloud-engineering-connector/orchestrator-ledger.js`

No test-fixture import/reference was found in these six runtime modules. The canonical proof fixture is imported by test files, and the test helper resides under `cloudflare-test/`. This is a bounded source-level result, not an automated repository-wide import-boundary guarantee. A dedicated static test should reject any production module importing from `cloudflare-test/` and should reject runtime references to `seedVerifyingTaskForReviewTest`.

**Disposition:** the helper is not observed crossing into the inspected runtime entrypoints; retain the explicit automated import-boundary test as an outstanding acceptance condition. Do not mark the boundary CI-enforced.

### 18.2 #603 signer-keyset regression — test quality correction

At #603 baseline, `test/orchestrator-admission.test.js` contains a test titled “Platform Admission Grant cryptographically binds the Signer keyset version.” Its body decodes the grant and asserts `decoded.claims.signerKeysetVersion === 1`; it does not attempt verification with a substituted expected keyset version or otherwise prove rejection of a mismatched version.

At #683 baseline, `test/orchestrator-admission.test.js` has no corresponding signer-keyset-version assertion. The #683 signer suite does contain a distinct keyset rollback test (“keyset version rollback is rejected before proof replay processing”), which exercises the issuance registry's monotonic version control. These are different properties.

**Required regression:** add a test-only verification case that issues a grant at keyset version N, verifies it against the exact expected version N, then changes only the expected signer keyset version and requires `verifyTaskAdmissionGrant` to reject. Keep the issuance-registry rollback test as a separate control. Do not describe the old #603 decode-only test as sufficient cryptographic binding evidence.

### 18.3 Exact Registry reservation call path and transaction boundary

The inspected path is:

1. Scheduler calls Directory Signer's `/internal/v1/reserve-registry-admission`.
2. Directory Signer validates Scheduler proof and Registry operation/claim evidence, computes the Registry linkage digest, and signs a short-lived reservation assertion.
3. `createTenantDirectoryAdapters(...).registryAdmissionStore.reserveRegistryAdmission` routes to the tenant-scoped TenantDirectory Durable Object.
4. `TenantDirectory.reserveRegistryAdmission` verifies the assertion against the exact operation, outbox, attempt, claim request, claim principal, claim generation, claim JTI, and claim lease expiry.
5. Inside `storage.transactionSync`, it re-reads the Registry operation root, outbox, and claim event; checks that the outbox remains LEASED and the claim tuple is unchanged; rejects conflicting reuse; inserts the immutable reservation row; and reads the persisted row back before returning success.

This establishes an atomic reservation-row write and exact read-back within the TenantDirectory Durable Object. It does **not** establish a cross-object atomic transaction with the Orchestrator Ledger. The reservation method does not mutate/consume the Registry outbox lease in the same transaction, and the Ledger's later Task-admission transaction is a separate Durable Object boundary. Therefore do not claim that claim-lease consumption, reservation persistence, and Ledger Task admission are one atomic commit. The short expiry and exact claim tuple reduce stale-proof risk, but they do not erase the cross-DO failure window.

The separate `TenantRegistry.reservePermitAdmission` method is not this call path and must not be used as evidence for `reserveRegistryAdmission`.

**Required proof before stronger claims:** inspect and test the full failure matrix across (a) claim expiry or generation change after reservation, (b) lost Directory response after reservation commit, (c) Ledger createTask failure or timeout after reservation, (d) retry with same and changed admission/claim tuple, and (e) outbox reclaim/release behavior. The intended recovery must be explicit and idempotent; no cross-DO atomicity may be inferred.

### 18.4 Current PR #715 scan snapshot

GitHub's live PR metadata now reports PR #715 HEAD `4c6bd95879536507524e4081cba90f0279f0f26c`. Full History Secret Scan run `49994368898` completed successfully for that exact HEAD; its only job, `Gitleaks PR diff and all fetched refs`, completed successfully. The commit's combined status endpoint returned no status entries. An earlier scan `49941253339` passed on prior HEAD `c6082861738a6944f7ca0c4454501203c0650300` and is superseded for current-head reporting. This establishes the secret-scan result for current PR #715 HEAD only; it is not evidence that the full CI matrix ran, and it does not resolve allowlist necessity.

### 18.5 Updated disposition

- The six inspected runtime modules show no test-fixture import; automated repository-wide enforcement remains NOT IMPLEMENTED / UNKNOWN.
- The #603 keyset test is weaker than its title implies; a true expected-version substitution rejection test is required.
- TenantDirectory reservation persistence is transactionally guarded inside its own Durable Object; cross-DO atomic consumption with Ledger admission is NOT ESTABLISHED.
- No tests, npm commands, Wrangler dry-runs, migrations, runtime code, bindings, secrets, Main, Production, staging resources, merge, or deployment were changed or executed.

## 19. Tenth atomic inspection — cross-boundary failure/retry evidence matrix

**Inspection date:** 2026-12-17.  
**Exact source baseline:** PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**Method:** exact source reads of Scheduler, Orchestrator Ledger, TenantDirectory reservation implementation, and the corresponding test files. No tests were executed in this inspection.

### 19.1 What is already positively covered

| Boundary / property | Exact existing test evidence | Assessment |
|---|---|---|
| TenantDirectory reservation exact replay | `cloudflare-test/tenant-directory-registry-admission-reservation.test.js`: “pins the exact claim tuple and makes identical reservation replay idempotent” | Covered at TenantDirectory DO seam |
| Same Admission ID with changed linkage | Same file: “rejects same admission ID with a changed linkage digest without mutating the reservation” | Covered |
| Reserved Outbox cannot be reclaimed after lease expiry | Same file: “holds a reserved Outbox in LEASED and requires reconciliation after lease expiry” | Covered; fail-closed hold |
| Scheduler Registry-linked happy path and proof revalidation | `test/platform-admission-scheduler.test.js`: “Registry claim, Directory reservation, authorization, Grant and Ledger admission share one linkage digest” | Covered with mocked Directory/Ledger seams |
| Scheduler reuses exact stored Directory proof after Platform Signer response loss | Same file: “reuses the exact stored Directory proof when Signer commits a Grant but its response is lost” | Covered; this is Signer-response loss, not Directory-reservation-response loss |
| Scheduler retries generic dependency and queue-completion failures | Same file: transient completion RPC failure case and scheduled handler outer catch | Covered in generic flow; not a full Registry-specific response-loss scenario |
| Ledger Task/Receipt/Claim Candidate/Outbox/worker-assertion atomic rollback | `cloudflare-test/orchestrator-ledger-admission.test.js`: “rolls back Task, Receipt, Outbox, Claim Candidate, and one-time assertion together on persistence failure” | Strong same-DO atomicity evidence |
| Ledger exact Grant replay and one-time immutable receipt | Same file: “stores an immutable one-time Admission Receipt with the Task and returns only a verified replay” | Covered; same Task/Receipt/Outbox are not duplicated |
| Concurrent identical Task admission | Same file: “serializes concurrent identical admissions into one Task, Receipt, Claim Candidate, and Outbox event” | Covered |

### 19.2 Important distinction — three different response-loss windows

Do not collapse these into one generic “retry tested” claim:

1. **Directory reservation committed, response lost:** TenantDirectory has exact-replay idempotency, but no Scheduler integration test currently demonstrates that a committed reservation followed by a lost Directory RPC response is retried and then proceeds exactly once through authorization, Grant issuance, and Ledger admission.
2. **Ledger Task admission committed, response lost:** Ledger exact replay is tested at its own DO boundary, but no Registry-linked Scheduler integration test demonstrates the full lost-response path from `createTask` commit through Scheduler retry, Ledger replay, and queue completion.
3. **Scheduler queue completion committed, response lost:** a generic transient completion failure is covered, but the Registry-linked path is not independently exercised across this exact window.

These are not proof of a production defect; they are missing cross-boundary integration evidence.

### 19.3 Scheduler response contract does not echo the full claim tuple

At the inspected #683 baseline:

- Ledger's `prepareRegistryClaimForAdmission` returns `claimRequestId`, `claimAssertionJti`, `claimGeneration`, `claimEventId`, and `leaseUntil`.
- Directory Signer's `prepareRegistryAdmission` response echoes `claimGeneration` and `claimLeaseUntil`, but not `claimRequestId` or `claimAssertionJti`.
- Directory Signer's reservation response echoes `claimGeneration`, but not the complete claim tuple.
- Scheduler's `validateRegistryPreparation` checks generation and lease expiry, but does not compare the request ID/JTI to the Ledger claim response. `validateRegistryReservation` checks generation and linkage digest, but not request ID/JTI/lease expiry.

The Directory Signer internally reads and verifies the authoritative claim tuple, and the reservation assertion binds it. Therefore this is classified as a **response-contract hardening gap**, not evidence that the underlying reservation currently accepts a substituted claim.

**Required hardening candidate:** echo `claimRequestId`, `claimAssertionJti`, `claimGeneration`, and `claimLeaseUntil` in both preparation and reservation responses; require Scheduler to compare all four against its Ledger claim result and reject any mismatch before authorization or Grant issuance. Add negative tests for each individual field substitution and for a lease that expires between prepare and reserve.

### 19.4 Exact failure/recovery tests required before integration acceptance

Add Registry-linked integration tests at the Scheduler seam with a real TenantDirectory DO test instance where feasible:

- R01 — reservation commits, Directory response is dropped; retry returns the exact persisted reservation and proceeds without duplicate reservation rows.
- R02 — reservation commits, then claim lease expires before authorization; authorization fails closed, Outbox remains held, and no Grant or Task is created.
- R03 — Ledger commits Task/Receipt/Claim Candidate/Outbox, then the RPC response is dropped; retry uses the same Grant and idempotency scope, returns verified Ledger replay, and completes the queue exactly once.
- R04 — queue completion RPC response is dropped after completion commit; the next Scheduler pass observes the durable terminal queue state and does not recreate or re-admit the Task.
- R05 — Directory preparation/reservation responses substitute each of claimRequestId, claimAssertionJti, claimGeneration, and claimLeaseUntil; Scheduler rejects before downstream authorization/Grant.
- R06 — reservation conflict, changed linkage, changed admission ID, expired claim, and attempted outbox reclaim each remain fail-closed with no second Task.
- R07 — unknown or ambiguous Directory/Registry state remains reconciliation-required; it must not be reclassified as a safe retry or a successful terminal outcome.

### 19.5 Updated technical conclusion

The implementation has meaningful atomicity and idempotency controls **within each Durable Object**. TenantDirectory protects its reservation and holds a reserved Outbox; Orchestrator Ledger commits Task, immutable Admission Receipt, Claim Candidate, Outbox event, and one-time worker assertion in a single transaction. Scheduler preserves exact proof material across selected retries.

However, no shared transaction spans TenantDirectory and Orchestrator Ledger. Correctness therefore depends on idempotent replay, durable reconciliation state, and the missing cross-boundary failure tests above. The system must be described as a sequence of fenced, idempotent local transactions—not as one globally atomic transaction.

**Disposition:** retain fail-closed behavior; do not introduce a cross-DO “atomic commit” claim. The seven R-series tests and response-contract hardening remain NOT IMPLEMENTED / NOT RUN. No runtime source, schema, migration, binding, secret, Main, Production, merge, or deployment changed.


## 19. Tenth atomic inspection — Registry claim recovery, reservation replay, and Ledger commit fencing

**Inspection date:** 2026-12-17.  
**Exact source baseline:** PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**Scope:** `platform-admission-scheduler/worker.js`, `platform-admission-directory-signer/worker.js`, `orchestrator-ledger.js`, `identity/tenant-directory.js`, and `test/platform-admission-scheduler.test.js`. Source inspection only; no tests executed.

### 19.1 Positive controls now established

1. **Ledger claim intent is deterministic and durable.** `prepareRegistryClaimForAdmission` derives a stable `claimRequestId` from the exact tenant/project/task/environment/operation/outbox/attempt/request-digest tuple. It stores a PREPARED claim assertion and JTI before the Directory RPC.
2. **Lost response during the initial claim RPC has an explicit recovery path.** If the Directory may have committed the claim but the RPC/response is lost, the Ledger leaves the local attempt PREPARED and reuses the exact persisted assertion bytes on retry. It then reads the Directory claim context and only changes local status to CLAIMED after exact scope, JTI, generation, event ID, and lease equality checks.
3. **Directory reservation replay is exact, not permissive.** `TenantDirectory.reserveRegistryAdmission` returns replay only when all immutable admission, operation, outbox, attempt, digest, and claim-generation fields match. A conflicting tuple is rejected.
4. **Directory receipt expiry is fenced by Registry lease expiry.** `authorizeAndSign` computes receipt expiry as the minimum of Scheduler assertion expiry, 120 seconds, and the Registry claim lease expiry. It fails closed if the Registry lease has already expired.
5. **Ledger Task commit has its own strong atomic boundary.** `createTask` rechecks Grant expiry inside the synchronous Ledger transaction. Within that transaction it consumes the authenticated Worker Assertion and persists Task, immutable Admission Receipt, Claim Candidate, and Outbox Event. The unique Admission ID/JTI/Task constraints and exact replay checks protect duplicate Task admission. SQL failure rolls back these Ledger-local writes.

These are real positive controls, but they apply to separate boundaries; they do not form one distributed transaction.

### 19.2 Recovery boundary that remains unresolved

After the Ledger claim attempt reaches local status CLAIMED, a retry does not create a new claim attempt. It reads the Directory reservation context and requires the same claim request ID, assertion JTI, generation, event ID, and lease expiry. If that context is missing, expired, or different, the method returns `REGISTRY_CLAIM_RECONCILIATION_REQUIRED`.

The Directory reservation row is immutable and exact-replay-only. If the original reservation was committed but its response was lost, retry with the same claim tuple can return the exact existing reservation. If the claim lease has expired or a different generation is presented, the existing reservation does not become a new reservation; it conflicts or fails linkage validation.

This is fail-closed, but the inspected path does not demonstrate an automated recovery protocol that safely terminalizes, releases, or supersedes the old claim/reservation and resumes the same admitted Task intent. The current evidence therefore supports **safe refusal**, not **complete liveness/recovery**.

### 19.3 Existing test coverage versus required failure matrix

The #683 Scheduler test file has one end-to-end Registry-linked test. It verifies the successful order:

`Ledger claim → Directory prepare → Directory reserve → Directory authorize → Grant issue → Ledger createTask`

It also verifies a retry when a Grant already exists: Ledger claim, Directory prepare, Directory reserve, Ledger createTask. That proves a bounded replay path for an already-issued Grant.

The test does **not** exercise the following failure cases against real production modules and durable state:

- Reservation committed, Directory response lost, then retry with the same claim tuple.
- Reservation committed, then Registry claim lease expires before Grant issuance.
- Reservation committed, Ledger `createTask` fails or times out; retry with the same Grant and same claim tuple.
- Reservation exists but claim generation changes; prove deterministic fail-closed behavior and the documented recovery/terminalization route.
- Ledger claim RPC commits remotely but response is lost; prove exact assertion replay and no second claim generation.
- Crash after Ledger Task/Receipt/Outbox commit but before Admission Intent completion; prove the next scheduler pass replays the same Ledger evidence and completes the intent without a second Task.
- A claim attempt in local CLAIMED state whose Directory lease expires; prove the system does not remain indefinitely stuck without an explicit operator/reconciliation outcome.

### 19.4 Signer keyset-version verification assertion

The #683 `verifyTaskAdmissionGrant` implementation validates a positive expected `signerKeysetVersion` and includes it in the exact expected-claims comparison. The existing grant-verification test verifies a correct version and substitutes other claims (such as Scheduler and Directory proof digests), but does not mutate only `signerKeysetVersion`.

Required test-only regression: verify the issued Grant using its correct expected keyset version, then alter only the expected version and require `TASK_ADMISSION_INVALID`. This is a missing regression assertion, not a confirmed production defect.

### 19.5 Engineering disposition

- **Keep:** deterministic PREPARED claim intent, exact assertion replay after uncertain Directory response, immutable exact Directory reservation, Registry-lease-clamped Directory Receipt expiry, and Ledger-local atomic Task/Receipt/Candidate/Outbox commit.
- **Do not claim:** one atomic transaction across Ledger, TenantDirectory, and TenantRegistry; atomic consumption of Registry claim JTI together with Ledger Task creation; or complete automatic recovery after lease expiry.
- **Priority blocker:** specify and test the terminal recovery protocol for a locally CLAIMED but expired/missing/mismatched Directory claim context, including how immutable reservation records are reconciled without rewriting their meaning.
- **No runtime implementation is authorized by this audit entry.** Any recovery design must first define immutable state transitions, idempotency keys, lease fencing, and proof of no duplicate Task or Registry effect.

### 19.6 Execution record

No test command was run. No runtime source, schema, migration, Wrangler binding, secret, Main, Production, staging resource, merge, or deployment was changed.


## 20. Eleventh atomic inspection — Reservation Outbox freeze and deferred terminalization

**Inspection date:** 2026-12-17.  
**Exact source baseline:** PR #683 HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.  
**Scope:** `identity/tenant-directory.js` claim transition, schema-v17 reservation triggers, and Ledger claim recovery.

### 20.1 Stronger source evidence changes the interpretation of lease expiry

The schema-v17 reservation trigger set includes `tenant_directory_registry_admission_reservations_outbox_fence`. Its guard rejects **every UPDATE** to a Registry Outbox row once a reservation exists. The source comment explicitly states that a v17 reserved Outbox is deliberately frozen in LEASED; lease expiry is not a release authority; a later signed Registry terminal receipt / Directory ACK migration must define the only exit.

The Directory `claimOutbox` method independently returns `REGISTRY_OUTBOX_RECONCILIATION_REQUIRED` when an unreserved LEASED claim has expired. It does not silently reclaim that expired claim in the inspected code. For a reserved Outbox, the DB trigger prevents a new generation or other mutation regardless of lease expiry.

Therefore the state is not an accidental missing retry. It is an intentional safety hold awaiting a future terminalization protocol. Section 19's “recovery gap” is retained but its interpretation is refined: **the system deliberately sacrifices automatic liveness to avoid releasing or reassigning an Outbox after durable admission reservation**.

### 20.2 Terminalization dependency is now explicit

A reserved Outbox can only leave LEASED through a future protocol that must bind, at minimum:

- exact immutable Registry operation, outbox, attempt, tenant, project, task, and environment;
- the exact reservation and claim generation/JTI;
- authoritative Registry terminal receipt and its canonical digest;
- Directory ACK identity and idempotency key;
- compare-and-set transition from LEASED to the permitted terminal state;
- proof that no second Task admission or external Registry effect can be produced;
- retry/replay behavior after a lost terminal receipt or ACK response.

No such post-reservation terminal receipt / Directory ACK transition was located in the inspected #683 source path. Do not remove the Outbox freeze or add a generic lease-expiry release. Either would weaken the existing safety invariant.

### 20.3 Updated system disposition

- **Safety:** reserved Outbox is immutable/frozen; expired lease does not authorize reassignment. This is a deliberate fail-closed control.
- **Liveness:** post-reservation completion/terminalization is not yet demonstrated by the inspected source set.
- **Atomicity:** reservation insert and Outbox freeze are enforced in the same TenantDirectory DO database transaction boundary; Ledger Task/Receipt/Candidate/Outbox writes are atomic in the separate Ledger DO; no cross-DO transaction exists.
- **Next root implementation target:** a separately specified signed terminal-receipt + Directory ACK protocol, with durable idempotency and negative tests, before attempting any release/reclaim path.
- **Do not:** change the existing v17 freeze trigger, reinterpret lease expiry, mutate existing reservation rows, or perform a migration/deployment on the basis of this source-only audit.

No runtime source, schema, migration, binding, secret, Main, Production, staging resource, merge, or deployment was changed. No tests were run.


## 21 — Terminalization contract: existing Registry gate versus missing production path

Exact source inspected from the #683 lineage as present at the documentation-only #705 head `7ca0c1f31f2e17a841553412ad8242b7c12a8683`:

- `cloud-engineering-connector/tenant-registry.js`:
  - `resolvePermitAdmission` reads `OrchestratorLedger.getTerminalTaskReceipt` (around lines 1562–1652), then `TenantDirectory.getRegistryOperationReceipt` (1665–1721).
  - It requires a valid v2 Ledger receipt, exact Task/Tenant/Project binding, terminal state `COMPLETED`, and a structurally valid completion-review proof. It then requires a Directory receipt bound to the exact operation, request digest, attempt, event revision, `operationState=COMPLETED`, `outboxState=ACKNOWLEDGED`, and `sourceLedgerReceiptDigest === ledgerReceipt.receiptDigest`.
  - Registry records the resolution event and receipt and deletes the scope lock in one Registry-local `transactionSync`; the release trigger independently requires the matching revision-2 `tenant.permit.admission.resolved` event and `pr-...` change receipt. This is a real Registry-side fail-closed resolution gate, not a complete cross-DO protocol.
- `cloud-engineering-connector/orchestrator-ledger.js`:
  - `getTerminalTaskReceipt` reconstructs a v2 receipt from Task, Admission Receipt and Completion Review rows and computes a canonical digest; it does not issue an immutable signed Terminal Receipt backed by an independent Terminal Attestation.
  - The production worker transition path explicitly returns `REGISTRY_TERMINALIZATION_NOT_READY` for terminal transitions on Registry-bound Tasks (around lines 4435–4444). The Completion Review path applies the same hold to terminal review outcomes (around lines 3893–3904). The source comment explicitly says the dedicated terminalization transaction is still required.
- `cloud-engineering-connector/identity/tenant-directory.js`:
  - Schema v13 states that accepted Registry operations remain scoped/locked pending a later Directory-authenticated terminal receipt protocol (around lines 1829–1833).
  - Schema v17 freezes every update to a reserved Registry Outbox row (around lines 1059–1064); Lease expiry is not release authority.
  - The only production receipt getter found, `getRegistryOperationReceipt` (around lines 3043–3153), validates the immutable acceptance record and returns `terminal: false`, the acceptance event revision, and `sourceLedgerReceiptDigest: null`. It does not emit a terminal event or ACK.
  - The class's Registry-operation methods inspected are acceptance, claim, reservation, reservation-context, receipt-read and active-operation discovery; no production terminal ACK/receipt mutation method was found in this source file.
- `cloud-engineering-connector/identity/tenant-directory-adapter.js` exposes the admission/claim/reservation/read methods but no terminal ACK method.
- `cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js` supplies both `getTerminalTaskReceipt` and `getRegistryOperationReceipt` through test-installed stubs. The success test fabricates `terminal: true`, `COMPLETED`, `ACKNOWLEDGED`, revision 2, and the matching Ledger digest. It therefore verifies Registry validation and release logic against synthetic authority responses; it is not an end-to-end production integration test.

### Reconciled finding

The previous statement that Registry has no terminalization protocol was too broad. Registry-side validation, resolution receipt creation, scope-lock deletion, and replay handling already exist. However, the production chain cannot currently satisfy that gate through the inspected Ledger and Directory APIs:

1. Registry-bound Ledger terminal transitions are fail-closed pending a dedicated Terminal Attestation transaction.
2. Directory's production receipt getter only returns the accepted, non-terminal state; the v17 Outbox fence blocks mutation after reservation.
3. The passing Registry release test substitutes fake terminal responses for both upstream authorities.

Therefore **the end-to-end terminalization path is NOT IMPLEMENTED / NOT QUALIFIED**, while the Registry-side consumer gate is implemented. Do not weaken the Ledger terminal guard or the Directory Outbox freeze to make the test pass.

### Atomic implementation contract required before runtime changes

A future narrowly scoped implementation must provide, in order:

1. **Ledger authority:** a dedicated transaction validates the exact Task/Tenant/Project, Registry linkage digest, Admission Receipt, execution Lease generation, independent Terminal Attestation, and completion/no-effect policy. It persists an immutable Terminal Receipt plus idempotency key and corresponding outbox event atomically. Worker-supplied state/digest or a completion-review vote alone is insufficient.
2. **Directory authority:** a separately authenticated operation consumes that exact signed Ledger Terminal Receipt; validates operation/outbox/attempt/claim generation/JTI/request digest and receipt digest; performs a compare-and-swap from the reserved LEASED state to the one permitted terminal ACK state; appends immutable event revision 2 and a Directory terminal receipt bound to the Ledger receipt digest. The v17 freeze remains the default; a future migration may replace it only with an exact proof-gated transition, not a generic update exemption.
3. **Registry finalization:** `resolvePermitAdmission` re-reads both authorities, verifies all exact bindings and digests, then writes its existing resolution event/receipt and deletes the scope lock atomically inside Registry.
4. **Crash/replay proof:** tests must cover lost Ledger commit response, lost Directory ACK response, lost Registry response, duplicate and conflicting idempotency keys, stale attempt/generation, mismatched digest, expired lease, cross-tenant/project substitution, concurrent finalizers, unavailable authorities, and second-call replay. Each uncertain response must resume the same durable identity; no new identity may be minted to bypass ambiguity.

### Disposition

- Registry-side resolution consumer: **SOURCE-VERIFIED**.
- Ledger signed Terminal Attestation + atomic terminalization transaction: **MISSING / BLOCKED**.
- Directory terminal ACK mutation + signed terminal receipt: **MISSING / BLOCKED**.
- Production adapter/caller wiring and cross-DO recovery: **MISSING / NOT QUALIFIED**.
- End-to-end terminalization: **NO-GO**.
- No runtime source, schema, migration, Wrangler binding, secret, Main, Production, staging resource, merge, or deployment changed. No tests were run in this documentation-only step.


## 22 — Full-history secret scan failure: exact false-positive coordinates and unresolved count parity

Workflow run `50079446706` (Full History Secret Scan) was executed on the then-current PR #705 HEAD `7ca0c1f31f2e17a841553412ad8242b7c12a8683`. Its merge-resolution stage completed with `covered=238`, `eligible=237`, `unsupported=0`, `unscanned=0`; the full-history baseline stage then exited 2 and failed closed.

The redacted-safe log reported four `generic-api-key` findings:

- `8d00c96d0817be5aa6437be9cf10cc05c7314575`, `security/tests/test_full_history_scan_orchestration.py:315`
- `a0eacc025682d4f5dc174a8f1344e3bb67974d23`, same path and line
- `fb79e2eb4ca471356b41a4e605149bc906b7d47f`, same path and line
- `6cb32e784ead2c2e7604093a8490e4d2cede46c0`, `security/validate_gitleaks_allowlists.py:458`

Exact historical source inspection shows these spans are not live credentials: they contain the SHA-256 pin for the Gitleaks `generic-api-key` rule regex, referenced by a regression test and by the validator itself. The test file at the audited current head no longer contains the historical line. This supports a **false-positive classification for the four inspected spans only**; it does not waive the scanner's failure or establish that the rest of history is clean.

The workflow's preceding Git object inventory reported 10,293 reachable commits and 238 merges. Gitleaks reported 9,947 commits scanned. Subtracting the 238 merges leaves 10,055 non-merge commits, still 108 more than Gitleaks' reported count. The meaning of Gitleaks' commit count and the 108-commit delta are **UNRECONCILED**; do not describe the baseline as a complete history pass until a deterministic commit-coverage reconciliation explains it.

### Required bounded repair

1. Preserve the `generic-api-key` detector and fail-closed baseline.
2. If the four spans are admitted as historical synthetic metadata, add only exact commit + path + line + rule + literal-pattern allowlist records, and add independent validator tests proving that changing any one coordinate causes rejection. Do not add a path-wide, rule-wide, or regex-only exception.
3. Reconcile the 108-commit count delta against the captured reachable commit graph. Produce a machine-checkable partition of every reachable commit into scanned, merge-resolution-scanned, intentionally empty/no-diff, or unsupported; every category needs an exact commit SHA and reason. Unknown or omitted commits fail closed.
4. Rerun the baseline on the exact new HEAD. Only after a clean baseline may the separate legacy allowlist-necessity proof run. Necessity remains **UNKNOWN / NOT RUN**.

No Gitleaks rule, allowlist, workflow, runtime file, schema, migration, binding, secret, Main, Production, staging resource, merge, or deployment was changed in this audit update.


## 23 — Terminal-state matrix, Ledger guard ordering, and missing authority prerequisites

Exact source baseline: PR #683 head `8440c484f0e7f3ed599561228c6209e50be4477d`.

### State semantics are not interchangeable

`orchestrator-core.js` defines only `COMPLETED`, `FAILED`, and `CANCELLED` as terminal. Registry's current `resolvePermitAdmission` accepts only `COMPLETED`; other terminal states return `TERMINAL_TASK_REQUIRES_ADJUDICATION` and retain the operation scope.

| Task outcome | Current Registry-bound behavior | Required authority before any release |
|---|---|---|
| `COMPLETED` | Ordinary worker transition and completion-review completion both return `REGISTRY_TERMINALIZATION_NOT_READY`. | Independent proof of the exact external effect/result, not merely reviewer approval or executor-supplied evidence. |
| `FAILED` | Ordinary worker terminal transition is held by the same Ledger guard; Registry would operator-hold a terminal non-COMPLETED receipt. | Independently observed failure boundary and proof of no committed effect, or a separately verified compensation result. |
| `CANCELLED` | Ordinary worker terminal transition is held by the same Ledger guard; Registry would operator-hold a terminal non-COMPLETED receipt. | Independently observed cancellation/fencing boundary and proof that no effect committed, or verified compensation. |
| `DISPUTED`, `BLOCKED`, `QUARANTINED` | Non-terminal states; no Registry scope release path is authorized by the inspected resolver. | Explicit adjudication/reconciliation contract; never reinterpret as terminal success. |

The completion-review receipt is immutable and independently reviewer-authenticated, but it binds the reviewer to the Task commit/evidence digest and review decision. It does **not** independently observe the external Task effect. The `PROVISIONALLY_SUPPORTED` policy does not change this authority boundary.

### Guard ordering and anti-replay behavior

- In `transitionTask`, Ledger validates the exact worker/tenant/project/task and live Lease generation, consumes the one-time Worker JTI inside `transactionSync`, and then returns `REGISTRY_TERMINALIZATION_NOT_READY` for Registry-bound terminal transitions. The Task and Lease remain unchanged; the assertion consumption commits intentionally.
- In `submitCompletionReview`, Ledger similarly consumes the Reviewer JTI before the Registry terminalization guard. It returns without writing the completion-review receipt, changing the Task/request, releasing the review Lease, or enqueuing the review Outbox event.
- Existing review-submission regression test explicitly checks Reviewer JTI consumption and unchanged review/Task state. Existing ordinary-transition regression checks unchanged Task and execution Lease, but did not check Worker JTI consumption or exact-token replay rejection.
- Child PR #720 adds those two missing assertions to the ordinary-transition test: the JTI row must exist for the expected worker/operation, and replaying the same assertion must return `AUTHENTICATED_WORKER_REQUIRED`. Its first CI run failed before tests because npm audit found `semver@7.8.5` affected by GHSA-rfgr-cjwv-66j6. The same PR now includes a separate lockfile-only remediation to `semver@7.8.6`; the sole parent range in the lockfile is `sharp`'s `^7.8.5`, which admits the patched version. Exact PR #720 head: `f9ce64fd6400aa79d07af4535bc88b082c072984`, base #683 head `8440c484f0e7f3ed599561228c6209e50be4477d`, OPEN/DRAFT, two files, 27 additions / 5 deletions. CI run `50119566038` is **SUCCESS** (tests, npm audit, syntax checks, and Wrangler dry-runs); staging smoke was skipped. No production implementation changed.

### Authority gap that blocks safe terminalization implementation

The inspected source set has:
- a separately authenticated Completion Reviewer;
- an Executor/Worker assertion authority;
- Registry linkage, Directory claim/reservation, and Ledger admission receipts;
- a Registry-side resolver that cross-checks Ledger and Directory read receipts.

It does **not** establish an independently administered external-effect system of record, Artifact Authority, or Task-effect observer capable of issuing a verifiable terminal attestation. Adding a new signing key under the same Worker/Executor authority would not close this gap. A completion-review vote, a Worker-supplied `success=true`, a digest without independently retrieved bytes, or the Ledger's own Task state is not a substitute.

Before implementation, each Task class must declare its authoritative effect source and the observer's distinct identity/control boundary. For `COMPLETED`, the attestation must bind exact Task/Tenant/Project, Registry linkage digest, operation/outbox/attempt, Lease generation/fencing token, authoritative external operation reference, exact result/artifact version and digest, verifier policy/version, and observation time. For `FAILED`/`CANCELLED`, it must prove no effect committed or bind a verified compensating action. Ambiguous external outcomes remain `UNKNOWN`/operator hold.

### Atomic implementation sequence (gated)

1. Freeze a versioned Terminal Attestation contract per qualified Task class; reject classes without an authoritative SoR and independently readable evidence.
2. Add a Ledger-owned terminalization transaction that re-reads current Task, admission, Registry linkage, execution Lease/generation, and the exact verified attestation; persists immutable Terminal Receipt + deterministic idempotency record + Outbox event atomically; performs exact read-back; and only then commits the terminal Task state and Lease fencing transition.
3. Add a Directory terminal ACK method that authenticates the Ledger receipt, validates all immutable Registry/claim bindings, and uses a narrow CAS from the reserved `LEASED` state to the permitted terminal state. It must append revision-2 event and immutable Directory receipt in the same Directory transaction. Generic Outbox updates remain forbidden.
4. Keep Registry's existing resolver as the final consumer; it must re-read both authorities and release the Scope Lock only after exact digest/scope/revision agreement.
5. Add fault-injection tests for commit-before-response-loss at each DO boundary, duplicate and conflicting idempotency keys, stale Task version, stale Lease generation, wrong tenant/project/operation/outbox/attempt, artifact version substitution, missing/expired/revoked verifier identity, concurrent finalizers, authority unavailability, and exact replay.
6. Prove negative paths: Worker/Reviewer identities cannot mint Terminal Attestations; Directory cannot ACK a mismatched Ledger receipt; Registry cannot release from an acceptance-only Directory receipt; no timeout or expired Lease releases a reserved Outbox or Registry Scope Lock.

### Disposition

- Existing Registry-bound fail-closed guards: **SOURCE-VERIFIED**.
- Worker JTI consumption on blocked terminal transition: **SOURCE-VERIFIED; new explicit replay test in PR #720, CI NOT OBSERVED**.
- Independent effect-attestation authority: **NOT ESTABLISHED**.
- Ledger atomic terminalization transaction: **NOT IMPLEMENTED**.
- Directory terminal ACK transition: **NOT IMPLEMENTED**.
- Cross-DO end-to-end crash recovery: **NOT QUALIFIED**.
- No production code, schema, migration, Wrangler binding, secret, Main, Production, staging resource, merge, or deployment changed in this section. No tests were run in this documentation-only update.


## 24 — Exact PR #720 CI result and repeated full-history scan failure

Exact PR #720 head: `f9ce64fd6400aa79d07af4535bc88b082c072984`.

- Cloud Engineering Connector CI run `50119566038`: **SUCCESS**. Dependency installation, npm audit, all test suites, JavaScript syntax checks, and Wrangler dry-runs completed. Node test runner: 328/328 passed; Vitest suites: 47 files / 473 tests passed, plus the separately configured signer/scheduler suites (10 tests each). Staging smoke was skipped; no deployment occurred.
- Full History Secret Scan run `50119565977`: **FAILURE** at the final `Scan every fetched Git ref and reachable commit` step. PR diff scan, orchestration checks, Git object audit, and merge-resolution scan passed. Merge coverage was `covered=238`, `eligible=237`, `unsupported=0`, `unscanned=0`.
- Gitleaks reported 9,958 commits scanned (~33.40 MB) and four findings: three at `security/tests/test_full_history_scan_orchestration.py:315` in commits `8d00c96d0817be5aa6437be9cf10cc05c7314575`, `a0eacc025682d4f5dc174a8f1344e3bb67974d23`, and `fb79e2eb4ca471356b41a4e605149bc906b7d47f`; one at `security/validate_gitleaks_allowlists.py:458` in commit `6cb32e784ead2c2e7604093a8490e4d2cede46c0`. These are the same four historical synthetic/public rule-fingerprint spans already inspected and classified as false positives; the baseline nevertheless remains failed closed.
- The Git object audit counted 10,304 reachable commits and 238 merges. This leaves 10,066 non-merge commits, 108 more than Gitleaks' reported 9,958. The 108-commit coverage delta remains **UNRECONCILED**. Do not infer the missing commits are empty or harmless without an exact SHA-by-SHA partition.
- Allowlist necessity remains **UNKNOWN / NOT RUN**. No full-history security PASS is claimed, despite the passing CI test job.

### Disposition

- Test and syntax/ Wrangler dry-run CI: **PASS on exact PR #720 HEAD**.
- npm dependency advisory: **PATCHED in lockfile; audit PASS on exact PR #720 HEAD**.
- Full-history secret baseline: **FAIL / BLOCKED**.
- Merge-resolution coverage: **PASS (238/238)**.
- Non-merge commit coverage reconciliation: **BLOCKED (108 unresolved)**.
- No production code, schema, migration, Wrangler binding, secret, Main, Production, staging resource, merge, or deployment changed in PR #720.


## 25 — Owner-command terminalization bypass: RED reproduced, guarded, and CI-verified

Exact source baseline: PR #683 head `8440c484f0e7f3ed599561228c6209e50be4477d`.

### Bypass found

- `OrchestratorLedger.executeOwnerCommand` accepts `cancel`, `quarantine`, and `release`. It derives a Task transition and mutates the Task row directly inside its own `transactionSync`; it does not call the ordinary `transitionTask` method.
- Before this repair, the `cancel` branch allowed every non-terminal Task and then wrote `CANCELLED`, incremented/fenced the execution Lease, and dead-lettered pending/in-progress Outbox events.
- Unlike `transitionTask` and `submitCompletionReview`, it did not call `hasRegistryTerminalizationBinding`. A Task with a Registry linkage digest or any immutable Registry claim-attempt row could therefore be marked `CANCELLED` without independent terminal attestation.
- This did **not** directly release the Registry Scope Lock; the Registry resolver still requires its Ledger and Directory terminal receipts. The defect was a Ledger terminal-state/Lease-evidence bypass that could strand the cross-DO protocol and misstate Task outcome.

### Test-first RED evidence

Child PR #721 introduced a Cloudflare Durable Object regression test:
- creates a Task with a valid Task Admission receipt;
- inserts a valid PREPARED Registry claim-attempt record;
- invokes a cryptographically authenticated Owner `cancel`;
- expects `REGISTRY_TERMINALIZATION_NOT_READY`;
- verifies Task state/version, Lease, and Outbox remain unchanged;
- verifies the rejected Owner assertion is consumed and the rejection audit/receipt is persisted;
- includes a positive control proving non-Registry-bound Owner cancellation remains allowed.

On test-only head `378f4cb3f70cdb335ed652c6e4dd5a207d401a`, CI run `50120909237` failed exactly as expected: actual result was `applied=true`, while the test required fail-closed rejection. The other 47 Vitest files and 473 tests passed.

### Narrow production correction

On child PR #721 head `7b1955e7eb1cacd61b27fdc3ea153585f631e485`, `executeOwnerCommand` now applies `hasRegistryTerminalizationBinding` to `cancel` before any Task, Lease, or Outbox mutation. A Registry-bound cancellation returns `REGISTRY_TERMINALIZATION_NOT_READY`; the Owner assertion remains one-time consumed and the rejected command/audit receipt is committed atomically. Non-Registry-bound cancellation remains unchanged. No schema or migration change was required.

Exact-head Cloud Engineering Connector CI run `50121703153`: **SUCCESS**:
- Node test runner: 328/328 passed.
- Vitest: 48 files / 475 tests passed, including both new owner-terminalization cases.
- Additional configured suites: 10/10 and 10/10.
- npm audit, JavaScript syntax checks, and Wrangler dry-runs passed.
- Staging smoke was skipped; no deployment occurred.

### Security scan remains a separate blocker

Full History Secret Scan run `50121703105` on the same PR #721 head failed only at the full-history baseline step. Merge-resolution coverage passed 238/238 (237 eligible two-parent merges, zero unsupported, zero unscanned). Gitleaks reported the same four historical public rule-fingerprint/test-metadata coordinates documented earlier. Git object audit counted 10,315 reachable commits and 238 merges; 10,077 non-merge commits versus 9,969 reported scanned leaves a 108-commit delta, still **UNRECONCILED**. No full-history security PASS is claimed.

### Disposition

- Owner `cancel` bypass: **REPRODUCED / FIXED IN CHILD PR #721 / EXACT-HEAD CI PASS**.
- Owner `quarantine` and `release`: remain non-terminal transitions; no new restriction was added in this patch.
- Registry-bound ordinary worker/reviewer terminal guards: unchanged and preserved.
- Independent Terminal Attestation and Directory terminal ACK: still **NOT IMPLEMENTED / BLOCKED**.
- End-to-end Registry terminalization: **NO-GO**.
- PR #721 remains OPEN/DRAFT/NOT MERGED, stacked on PR #720. The production-source guard is modified only on that unmerged draft branch; Main/default and deployed Production are untouched. No schema, migration, Wrangler binding, secret, staging resource, merge, or deployment changed.



## 26 — Owner quarantine → release re-entry audit (PR #721 exact source head)

Audit target: PR #721 branch `fix/registry-owner-cancel-terminal-guard-20261217`, exact HEAD `7b1955e7eb1cacd61b27fdc3ea153585f631e485`. This is a bounded read-only source audit; no runtime source was changed by this section.

### Source facts

- `executeOwnerCommand` accepts Owner operations `cancel`, `quarantine`, and `release`. A valid `release` is permitted only when the current Task state is `QUARANTINED`; it changes the Task state to `VALIDATING`, increments the Task version, invalidates/fences the execution Lease, and emits a `task.transitioned` Outbox event.
- The same transaction calls `syncClaimCandidateInTransaction`. That function only indexes Tasks in `SCHEDULED`, `RUNNING`, or `VERIFYING`; for any other state, including `VALIDATING`, it deletes the Task's claim-candidate row.
- Explicit Task claim lookup and candidate discovery both restrict eligibility to `SCHEDULED`, `RUNNING`, and `VERIFYING`. Bounded candidate reconciliation uses the same eligibility set.
- Lease acquisition/renewal preflight also restricts Task state to `SCHEDULED`, `RUNNING`, and `VERIFYING`. A released Task therefore has no execution Lease and cannot renew one while it remains `VALIDATING`.
- The core state machine permits `VALIDATING → READY`, but not `VALIDATING → SCHEDULED`. The ordinary Ledger `transitionTask` method requires an already-live, worker-owned, generation-matched Lease before applying a transition. The inspected claim/lease paths cannot supply such a Lease to a Task that remains `VALIDATING`.
- The Registry claim-attempt row is not deleted or reset by Owner `release`. The existing Registry binding evidence therefore remains available to the terminalization guard.

### Finding and disposition

- **No direct quarantine → release → execution re-entry bypass was demonstrated in the inspected PR #721 source.** Release returns the Task to `VALIDATING`, not to an execution-eligible state; candidate synchronization removes it from the claim index, and claim/lease paths reject that state.
- The release path is therefore a quarantine-resolution transition, not proof that the original Registry operation has been safely resumed or re-authorized. The Task may remain stranded in `VALIDATING`; that is a liveness/operability gap, not evidence of unauthorized re-execution.
- The `task.transitioned` Outbox consumer's end-to-end behavior was not independently established by this bounded Ledger/core inspection. Do not infer cross-component safety from the Ledger state alone; inspect the exact consumer and any Scheduler state-promotion path before declaring the full workflow closed.
- Do not add a speculative blanket block to Owner `release`. Preserve the existing fail-closed Registry terminalization checks and the immutable claim-attempt evidence. Any future resume design must define whether it reuses the same claim attempt, creates a new authorized attempt, or requires explicit Registry/Directory reconciliation; it must not silently replay an external effect.

### Evidence boundary

- `orchestrator-ledger.js` at the exact PR #721 head: `syncClaimCandidateInTransaction` (lines 382–411); claim eligibility (lines 5041–5061); lease/renewal eligibility (lines 5982–5999 and 6196–6201); Owner release transition and Outbox enqueue (lines 6933–6950 and 7088–7111).
- `orchestrator-core.js` at the same head: legal transitions and `QUARANTINED → VALIDATING` owner-resolution rule (lines 20–35 and 125–130).
- PR #721 exact-head Cloud Engineering Connector CI run `50121703153` remains **SUCCESS**. This section itself is documentation-only; no new tests were run for it.
- PR #705 Full History Secret Scan run `50122502780`: **FAILURE** at `Scan every fetched Git ref and reachable commit`. PR diff scan, merge-resolution scan, object audit, and orchestration checks passed. The previously observed four historical findings and 108-commit reconciliation delta remain unresolved; no full-history security PASS is claimed.

### Disposition

- Direct Owner `quarantine → release → claim` bypass: **NOT DEMONSTRATED / NO-GO TO CLAIM SAFE WITHOUT CONSUMER AUDIT**.
- Task re-entry while state remains `VALIDATING`: **BLOCKED BY CURRENT CLAIM/LEASE ELIGIBILITY**.
- Safe resumption of the original Registry operation: **UNKNOWN / NOT IMPLEMENTED AS A PROVEN PROTOCOL**.
- Next required inspection: exact `task.transitioned` Outbox consumer and Scheduler state-promotion implementation on the same source lineage, followed by a regression test only if a concrete bypass or unintended state transition is found.
- PR #705 remains OPEN/DRAFT/NOT MERGED. No runtime source, Main/default, Production, schema, migration, secret, binding, staging resource, merge, or deployment changed.


### Cross-PR Executor boundary check — PR #603

- PR #603 source head `8e1776aac0cf2fc9649f43b51614e304b355bfe2`, file `platform-executor-gateway.js` (blob `c92d17e1f5bfc24d63c27b8a446dd1dcfeae5617`) limits Executor transition requests to `SCHEDULED → RUNNING` and `RUNNING → VERIFYING/BLOCKED/FAILED/RETRY_WAIT`. Its transition endpoint accepts only `SCHEDULED` or `RUNNING` as the expected state and delegates claims to Ledger `claimTask`.
- Thus the inspected PR #603 Executor API cannot itself promote a released `VALIDATING` Task into an execution-eligible state.
- PR #683 Scheduler worker source (blob `a7450221bebc22707f9b1d86877bf06663f9859f`) inspected in this pass contains the admission-intent completion/reconciliation path; no `task.transitioned` event consumer was identified in that file. This is not a repository-wide proof that no consumer exists.
- Cross-PR result: current inspected Ledger/core + Executor API paths provide no direct `QUARANTINED → VALIDATING → claim/execute` route. The remaining unknown is any separate outbox dispatcher/consumer or other Scheduler state-promotion path outside these inspected files. Until that is located and inspected, classify end-to-end release resumption as **UNKNOWN**, not safe or unsafe.


## 27 — Full-history scan count reconciliation: denominator defect isolated

This is a correction to the interpretation of the recurring raw 108-count difference; it does not change the failed security verdict.

### Exact script comparison

- PR #705 / PR #683 lineage script `security/run_full_history_secret_scan.sh`, blob `0c4117da583e93acc7245f2e2fa123f30205354d`, runs Gitleaks with `--all --no-merges --no-renames`. When Gitleaks returns non-zero (including the four historical findings), the script emits redacted finding coordinates and exits immediately. It contains no call to an eligible-commit coverage verifier.
- PR #603 lineage script `security/run_full_history_secret_scan.sh`, blob `3c006e9ef1b728a80e300161b6b2cb2b346eccb9`, does call `security/verify_gitleaks_commit_coverage.py`, but only after the same fail-closed baseline branch. Any baseline finding exits before the coverage verifier is reached.
- The PR #603 verifier's denominator is not the raw count of all non-merge commits. It derives scannable commits from text numstat fragments and excludes empty commits, whole-file deletions, binary-only changes, and mode-only changes; it separately handles deletion-only modifications and whole-file deletions.

### Corrected interpretation

- The observed difference between raw non-merge Git objects and Gitleaks' reported scan count (108 on the cited runs) is a **raw-count delta, not proof of 108 missed scannable commits**. The two counts have not been compared using the verifier's eligible-commit denominator on the failing runs.
- The actual full-history baseline remains **FAILURE** because Gitleaks reported four historical findings. This conclusion is independent of the count denominator.
- Commit-coverage completeness remains **UNKNOWN / NOT VERIFIED** on the PR #683/#705 lineage. The PR #603 verifier is a useful candidate implementation, but its current placement after the baseline early exit means it also cannot establish coverage when findings exist.
- Therefore prior wording that treated the 108 difference as a concrete missing-commit gap is too strong. Retain the raw delta as an observation, but do not label it a proven coverage gap or a proven harmless exclusion.

### Required atomic repair (not yet implemented)

1. Run the independent eligible-commit coverage verifier even when Gitleaks reports findings.
2. Capture baseline and coverage exit statuses independently; never allow a coverage failure to mask baseline findings or a baseline failure to skip coverage.
3. Emit a bounded summary containing expected eligible count, observed Gitleaks count, and both statuses; do not emit secrets or raw finding values.
4. Return failure if either baseline is non-clean or coverage is incomplete/mismatched.
5. Add orchestration regression tests proving the coverage verifier runs on both clean and finding-bearing baselines, and that both failure dimensions remain visible.
6. Port the verifier and semantics test only in a separate security-focused Draft PR; do not mix runtime code into this documentation-only PR.

### Disposition

- Four historical Gitleaks findings: **OBSERVED / BASELINE FAIL**.
- Raw 108 count difference: **OBSERVED / NOT A PROVEN COVERAGE GAP**.
- Eligible-commit coverage on PR #683/#705 lineage: **UNKNOWN / NOT VERIFIED**.
- PR #603 verifier placement: **INSUFFICIENT — unreachable after baseline findings**.
- No scanner source, workflow, runtime source, Main/default, Production, schema, migration, secret, binding, staging resource, merge, or deployment changed in this section.


## 28 — Security scan coverage-orchestration repair staged in PR #722

- Separate security-only Draft PR: [#722](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/pull/722), branch `security/full-history-coverage-on-findings-20261217`, exact current head `f3edf2731408041e68d55a47d364489c5b7c6977`, base PR #683 head `8440c484f0e7f3ed599561228c6209e50be4477d`.
- The branch adds the eligible-commit coverage verifier and a synthetic Gitleaks count-semantics fixture. The orchestrator captures the full Gitleaks log, aligns scan options with the verifier denominator (`--all --no-merges --no-renames`), runs coverage before the baseline-failure early exit, and emits separate baseline and coverage statuses.
- Regression tests require coverage to execute when the baseline has findings and require a coverage failure to remain visible both with a failing baseline and with a clean baseline.
- Initial implementation run `50124714643` exposed 14 orchestration test failures, including an unbound scan-log path and missing coverage calls. The script was corrected to define/capture the scan log and use the normalized scan options.
- Current exact-head run `50124881040`: the `Verify full-history scan orchestration` step is **SUCCESS**; merge-resolution scanning is still in progress. No final eligible-commit expected/observed count or baseline result is yet available.
- Allowlist integrity run `50124881090`: **SUCCESS**. Push allowlist run `50124873966`: **SUCCESS**.
- This repair does not suppress or allowlist the four historical Gitleaks findings. A passing coverage check cannot turn a finding-bearing baseline into PASS; either failing dimension keeps the workflow failed.
- PR #722 remains OPEN/DRAFT/NOT MERGED. No Main/default, Production, runtime product code, secrets, bindings, schema, migrations, staging resource, merge, or deployment changed.


## 29 — Exact eligible-commit coverage established on the security-repair branch

- PR #722 exact HEAD: `f3edf2731408041e68d55a47d364489c5b7c6977`, OPEN / DRAFT / NOT MERGED; security-workflow/orchestration only.
- Full History Secret Scan run `50124881040` completed **FAILURE**, but the failure dimensions are now separately observed rather than conflated:
  - Merge-resolution scan: `covered=238 eligible=237 unsupported=0 unscanned=0`.
  - Gitleaks non-merge scan reported `9,981 commits scanned`.
  - Independent eligible-commit verifier reported `expected_scannable_non_merge=9981 observed=9981`, status **PASS**.
  - Workflow emitted `GITLEAKS_COVERAGE_STATUS=PASS` and `GITLEAKS_BASELINE_STATUS=FAIL exit=2`.
  - Four historical `generic-api-key` findings remain at the previously inspected test-fixture / allowlist-validation coordinates. The baseline failure is therefore expected and remains fail-closed.
- The synthetic count-semantics fixture and scan-orchestration tests passed within run `50124881040`; the Gitleaks Allowlist Integrity run `50124881090` also completed **SUCCESS**. Push allowlist run `50124873966` completed **SUCCESS**.
- This closes the prior **UNKNOWN** eligible-commit count question for the exact PR #722 scan snapshot: the measured Gitleaks denominator and independent Git-derived eligible denominator agree at 9,981. It does not establish that the four findings are harmless by policy, does not prove allowlist necessity, and does not turn the overall security workflow green.
- PR #705 remains a separate documentation-only branch. Its exact HEAD at this update is `ac00ce7762360ebe3ad57edc71eb1821898e1096`; Full History Secret Scan run `50125234024` remains **FAILURE** on the four historical findings. That older workflow path does not emit the new coverage-verifier status; do not transfer PR #722's coverage PASS to PR #705's own run.
- No Main/default, Production, runtime product code, secrets, bindings, schema, migration, staging resource, merge, or deployment changed in this update.


## 30 — Post-update PR #705 identity and verification boundary

- The Section 29 documentation update created commit `b593c6b508d63b4edeedc2fca2b9ba6afec8d01a`; PR #705 now points to this exact HEAD, base `8440c484f0e7f3ed599561228c6209e50be4477d`.
- PR #705 remains OPEN / DRAFT / NOT MERGED, with exactly one changed file (this audit document), 1,112 additions / 0 deletions.
- A workflow-run lookup for the new documentation-only HEAD returned no runs at verification time. Therefore no exact-HEAD CI or security verdict is claimed for `b593c6b...`.
- The preceding exact-head scan `50125234024` was on `ac00ce7762360ebe3ad57edc71eb1821898e1096` and failed on the four historical findings. The separate PR #722 run `50124881040` establishes eligible-commit coverage for its own exact scan snapshot only; it is not a PR #705 run.
- No additional source, workflow, schema, migration, configuration, secret, binding, Main/default, Production, staging, merge, or deployment mutation occurred.


## 31 — Owner quarantine release: confirmed liveness gap; no speculative bypass

### Source facts on the reviewed PR #721 branch

- `OrchestratorLedger.executeOwnerCommand` maps Owner `release` from `QUARANTINED` to `VALIDATING`.
- On accepted release, the same Ledger transaction increments/fences the execution Lease (worker becomes NULL, lease expiry becomes zero, generation advances), synchronizes the Claim Candidate index, and appends a `task.transitioned` Outbox event carrying the new Task version.
- `syncClaimCandidateInTransaction` only indexes Task states `SCHEDULED`, `RUNNING`, and `VERIFYING`; for `VALIDATING`, it deletes the candidate.
- `OrchestratorLedger.claimTask` task-specific selection and candidate discovery both admit only `SCHEDULED`, `RUNNING`, and `VERIFYING`; `VALIDATING` is excluded.
- `OrchestratorLedger.transitionTask` requires a live execution Lease owned by the authenticated assigned worker, matching the current Lease generation. Owner release has just invalidated that Lease.
- `orchestrator-core.js` permits `VALIDATING -> READY -> SCHEDULED`, but the reviewed Ledger API exposes no validation-specific claim/lease operation that can acquire the first Lease while the Task is `VALIDATING`.
- The Owner release Outbox event is emitted after the Task transition; the reviewed source does not establish that its consumer independently performs validation or can grant a validation Lease.

### Determination

- This is a **confirmed liveness / resumability gap** in the reviewed source path, not evidence that Owner release can directly execute the Task effect.
- A Registry-bound Task released from quarantine is not immediately claimable for execution, which is the correct fail-closed posture; however, no reviewed authenticated path can acquire the validation authority needed to move it through `VALIDATING -> READY`.
- The exact external behavior of every deployed consumer and any out-of-repository validator remains **UNKNOWN**. Do not generalize this source finding into a claim about all deployed environments.

### Required remediation design — separate validation authority from execution authority

- Introduce or identify an explicit validation-work protocol with its own authenticated validator identity, scoped lease/fencing generation, immutable validation evidence, and atomic Ledger transition.
- Validation authority may move `VALIDATING -> READY` only after checking the original admission/Registry claim identity, current Task version, current policy/membership state, and any still-open Registry attempt. It must not mint an execution permit or perform the external Task effect.
- Only a subsequent scheduler-controlled transition may move `READY -> SCHEDULED`; execution claim/permit issuance remains behind the existing Registry admission and execution-start gates.
- Define replay/idempotency and stale validator lease recovery without allowing a stale validator or Owner command to overwrite newer Task state.
- Add adversarial tests for: release followed by validation claim; stale validation lease; duplicate release; changed Registry claim identity; validation rejection; policy/membership revocation during validation; no execution permit before READY/SCHEDULED; and concurrent Owner release / validator completion.
- Do not “fix” this by making `VALIDATING` eligible in `claimTask`, by restoring the old execution Lease, or by changing release directly to `SCHEDULED`. Those shortcuts conflate validation and execution authority.

### Scope and status

- Evidence source: PR #721 branch `fix/registry-owner-cancel-terminal-guard-20261217`, files `orchestrator-ledger.js`, `orchestrator-core.js`, and existing Claim Candidate eligibility tests.
- This is an architecture/audit finding only. No production source or test was changed in this step.
- Validation-lease protocol: **NOT IMPLEMENTED**. Deployed consumer coverage: **UNKNOWN**. Release resumability: **BLOCKED pending protocol**.
- No Main/default, Production, secrets, bindings, schema, migration, staging resource, merge, or deployment changed.


## 32. Owner quarantine release — cross-service identity and event-chain audit (2026-12-18)

### Exact source boundary

- Audit checkout: PR #705 exact HEAD `7c685231ec648443b5c204cdfbe2fa1f82ebddd7`, detached isolated workspace; repository status was clean before inspection.
- Ledger identity/Owner-cancel comparison: PR #721 exact source HEAD `7b1955e7eb1cacd61b27fdc3ea153585f631e485`. This is a separate Draft branch and its runtime change is not present in the #705 checkout.
- Scheduler/Directory/Admission source inspected at #683 base HEAD `8440c484f0e7f3ed599561228c6209e50be4477d`.
- This section is a source audit, not a runtime repair or CI result.

### Confirmed Ledger behavior

1. `executeOwnerCommand(release)` accepts only a Task currently in `QUARANTINED`, checks that an immutable Task Admission Receipt exists, and writes the next state as `VALIDATING`.
2. In the same Ledger transaction it advances/invalidates the prior execution Lease generation, clears the worker and expiry, calls `syncClaimCandidateInTransaction`, and appends a `task.transitioned` Outbox event.
3. `syncClaimCandidateInTransaction` only indexes Tasks in `SCHEDULED`, `RUNNING`, or `VERIFYING`; therefore a released `VALIDATING` Task is not indexed as a claim candidate.
4. Direct `claimTask(taskId)` independently queries only `SCHEDULED`, `RUNNING`, or `VERIFYING`. It cannot claim `VALIDATING`.
5. `transitionTask` requires a valid worker assertion and the current execution Lease fence. The invalidated Lease cannot be reused to advance the released Task.

### Confirmed Scheduler and identity boundary

- The Scheduler event-intake path inspected in `platform-admission-scheduler/worker.js` accepts `task.admitted` for admission processing; no `task.transitioned` revalidation consumer was found in the reviewed connector source.
- The scheduled assertion policy currently authorizes `orchestrator-scheduler/system/createTask`, Outbox publisher operations, Outbox consumer receipt recording, and DLQ archiving. It defines no Validator principal, role, or validation operation.
- Agent assertions include `claimTask` and other execution operations but no quarantine-validation operation. Adding a validation operation to the Scheduler's existing signing authority would not establish an independent Validator.
- TenantDirectory membership assertions establish tenant membership and authorization facts; they are not task-validation attestations and do not prove artifact integrity or Registry terminalization.
- Owner assertions authorize Owner `cancel`, `quarantine`, and `release`; Owner authority is not independent validation authority.
- PR #721's Owner-cancel guard is a separate, exact-head Draft candidate. Its CI success does not close this release-liveness gap and its source must not be assumed present on #705.

### Disposition

**CONFIRMED LIVENESS GAP — NOT PATCHED.** The event emitted by Owner release has no demonstrated Scheduler revalidation consumer, and the released Task is excluded from both the claim-candidate index and the Ledger's direct execution-claim query. The earlier conclusion that end-to-end resumption was merely UNKNOWN is narrowed for the inspected source chain: no in-repository `task.transitioned` consumer was found in this audit. This does not claim that no external operator or uninspected service exists.

Do not:
- make `VALIDATING` execution-claimable;
- restore the invalidated execution Lease;
- let the Scheduler or Owner mint its own independent validation proof;
- treat membership, Owner release, or an admission receipt as validation evidence;
- transition directly from `VALIDATING` to `SCHEDULED`;
- weaken Registry terminalization or artifact-verification fail-closed gates.

### Required independent authority contract before implementation

A valid repair requires a separately administered Validator identity and key boundary, not an additional operation under the Scheduler or Owner signer. The Ledger must verify a short-lived, task-scoped, tenant/project-scoped signed validation receipt that binds at minimum:

- Task ID, tenant ID, project ID, exact Task version and Owner release event ID;
- validation generation/fencing token and dedicated validation lease;
- current admission receipt and policy/membership version evidence;
- Registry linkage and terminalization state where applicable;
- artifact references and independently verified content digests where execution requires artifacts;
- validator identity/key ID, one-time JTI, issue/expiry times, outcome and canonical evidence digest.

The Ledger must atomically consume the Validator JTI, compare-and-swap the exact Task version/state and validation generation, append immutable validation evidence, and perform only `VALIDATING → READY`. Scheduler must separately perform authenticated `READY → SCHEDULED`; execution claim and Execution Permit issuance remain unavailable before that transition.

### RED-first acceptance matrix

Before a green implementation, add tests proving rejection and zero mutation for: missing Validator binding; invalid/revoked key; wrong tenant/project/task; wrong release event or Task version; stale validation generation/lease; expired receipt; replayed JTI; concurrent Owner quarantine/cancel; missing or changed admission evidence; revoked membership; unresolved Registry terminalization; unavailable or mismatched Artifact Verifier; and Scheduler attempts to schedule before `READY`. Add a positive control for a valid receipt and a response-loss/replay test proving exactly one `VALIDATING → READY` transition.

### Execution evidence and stop condition

- Static source inspection completed on the exact revisions listed above.
- No runtime source, schema, migration, Wrangler binding, secret, Main/default, Production, staging resource, merge, or deployment was changed.
- No test result is claimed. The isolated checkout initially had no `node_modules`; `npm ci --ignore-scripts --no-audit --no-fund` did not complete within the observed window and was stopped. Targeted RED/GREEN tests therefore remain NOT RUN.
- Stop implementation until the independent Validator's deployment boundary, key custody/rotation, trust-root provisioning, and authoritative validation inputs are specified and source-verifiable. Do not invent a Validator principal or reuse Scheduler/Owner credentials.
