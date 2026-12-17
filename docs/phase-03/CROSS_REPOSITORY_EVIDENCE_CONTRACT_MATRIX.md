# Phase 03 — Stage 04: Cross-Repository Evidence Contract Matrix

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

**Disposition:** PARTIAL — exact PR heads and selected pinned contracts/fixtures revalidated; Task-effect evidence remains unqualified.
**Date:** 2026-12-16

## Repository identity boundary

The demonstrated dependency set contains exactly four repositories:

1. `mohammadrezayaghoobi123-dev/Master_Brain`
2. `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub`
3. `mohammadrezayaghoobi123-dev/Chat-gpt`
4. `mohammadrezayaghoobi123-dev/master-brain-security-engine`

This agrees with `REPOSITORY_INVENTORY.md` at Master_Brain PR #55 HEAD `396d545a1353417c2661b3af3cffb66dfce7cbd9`. The inventory states that these four repositories are linked by imports, contracts, pinned CI checkouts or shared fixtures. No fifth repository is inferred.

## Live PR identity reconciliation

| Repository | PR | Exact head | Exact base | State | Relevant scope |
|---|---:|---|---|---|---|
| Master_Brain | #55 | `396d545a1353417c2661b3af3cffb66dfce7cbd9` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Repository inventory and cross-repository audit |
| Master_Brain | #21 | `1e693fca2824b90e64d470b5190321a45710c058` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Backend API/data contract candidate |
| Master_Brain | #52 | `d8a823a852fd66ba23a1e9203ec1256aab55b44e` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Eight-source cross-repository conformance manifest |
| Master-Brain-MCP-Hub | #76 | `3bfbaff21089b09aa425736c17c3e37ad5b5610d` | `b582139d56648601ecb8ac276cc3f5a776038613` | OPEN / DRAFT | Hub Brain API client and contract |
| Chat-gpt | #709 | `a255bc08860769f005c608b82a9752c9598bcf6b` | `f42982c78035b5ae284f4fe905b3df6538554e77` | OPEN / DRAFT | Phase 03 evidence audit; source baseline for Stage 04 analysis is parent commit `9a5255c1633ff5cb436b9dae2cb52cbd5039361f` |
| master-brain-security-engine | #30 | `890af421d10d6ea9a3e3f466c2e3919caf1a9438` | `1b41fe87fed8dc5341140f4c8c7cc38de72db945` | OPEN / DRAFT | MBREG1 Python/JavaScript Witness parity candidate |

These are branch candidates, not merged or deployed production identities.

## Contract reconciliation

### Brain Backend ↔ MCP Hub

| Element | Master_Brain source | Hub source | Assessment |
|---|---|---|---|
| API contract version | PR #21 `CONTRACTS/api_contract.md`, blob `4d2c820c9ca441390d5b9deb6375d66c2bdfe0fe`, version 1.2.0 | PR #76 `CONTRACTS/api_contract.md`, blob `24e36f85139f888220a1d1bb349084a16a7fb576`, version 1.2.0 | CONTRACT VERSION ALIGNED |
| BrainEntry domain | Backend PR #21 `CONTRACTS/data_contract.md`, blob `55ccf9530206c1b4ccaed34a205e64d3babd2558` | Hub PR #76 `CONTRACTS/data_contract.md`, blob `aae9b4b9aec6be9589326a09f463fef20efbc926` | Hub data contract explicitly scopes local Memory/Dedup domain; it is not the Backend PostgreSQL schema |
| Empty-store stats | Backend returns `lastUpdated: null` when empty | Hub expects nullable `lastUpdated` | SOURCE CONTRACT ALIGNED |
| Idempotency | Optional `Idempotency-Key`; same request replay, conflicting reuse 409 | Hub sends deterministic request digest key; treats ambiguous write outcome as UNKNOWN quarantine | SOURCE CONTRACT ALIGNED; no exactly-once claim |
| Semantic search | Backend returns 501 | Hub preserves 501 and forbids fallback | SOURCE CONTRACT ALIGNED |
| Service version | Backend health version 1.0.0 is package/service version | Hub package version 1.1.0; API contract separately 1.2.0 | NOT AN API VERSION CONFLICT |

The Backend API contract explicitly distinguishes service/package version from API contract version. Do not rewrite package versions to 1.2.0. The Hub data contract v1.2.1 describes its own local Memory/Dedup domain and expressly excludes the external Backend storage schema.

The Master_Brain cross-repository matrix records Hub PR #76 integration run `49664210273` as passed against an immutable Backend Main snapshot, including process-restart recovery. That is a pinned integration result, not proof of deployed Backend identity or Production conformance.

### Chat-gpt Task admission and terminalization

At Chat-gpt Stage 04 source baseline `9a5255c1633ff5cb436b9dae2cb52cbd5039361f`:
- `worker.js` exposes `task_submit`, whose documented and returned result is durable intent acceptance only.
- Scheduler processes admission intents and records admission evidence.
- Ledger owns internal Task/Lease state and validates internal receipt consistency.
- Tenant Directory assertions and reservations are control-plane authorization/admission evidence.
- The inspected source set does not establish an external Task runtime, effect-specific system of record, or independent effect observer.

Master_Brain's matrix at PR #55 records the Chat-gpt PR #706 Task Admission and Registry linkage candidate at SHA `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`. That is a different branch snapshot and must not be silently treated as identical to the PR #709 Stage 04 source baseline. The same matrix states that Registry terminalization is not implemented end-to-end and artifact verification remains unavailable/fail-closed.

### Security Engine and MBREG1 / TBFW

Security Engine PR #30 HEAD `890af421d10d6ea9a3e3f466c2e3919caf1a9438` contains Python/JavaScript Witness protocol parity work. Its AT-06 cross-repository sender-authentication contract is explicitly a proposal, not an implemented or production-enabled identity system.

The MBREG1 Witness protocol and TBFW are trust-bundle checkpoint / anti-rollback mechanisms. They are not Task execution witnesses and do not establish that an external Task effect occurred.

### Exact fixture equivalence checks

The Master_Brain PR #52 manifest pins eight source snapshots across the four repositories. Selected fixture copies were fetched at their exact manifest commits and their Git blob SHAs compared:

| Fixture group | Exact source commits | Observed blob SHA | Result |
|---|---|---|---|
| MBREG1 Witness protocol fixture | Chat-gpt `a7e11826759712d753f36623eeb2dbd3c2fd7aa0`; Security Engine `4ac79080344fff75d078b3205f5a05599f29bbda` | `4efd74c8e741aa132eb96e50cc6ee22f4c72cd4f` | BYTE-IDENTICAL |
| TBFW conformance fixture | Master_Brain `eae5594fabd3e9b0eb7a4a7849a3945ec0cb0349`; Chat-gpt `6f5d08af511326c8764a3441056a8a2afdd119f6`; Security Engine `6502b4f9357b65ea8bca5a3be519f99908a118d9` | `5ce1396b8aa62973e82401319a97c00b020fb636` | BYTE-IDENTICAL |
| TBFW schema | Same three TBFW source commits | `5030075e188a89639510715489769134c020df69` | BYTE-IDENTICAL |
| TBFW source manifest | Chat-gpt `6f5d08af511326c8764a3441056a8a2afdd119f6`; Security Engine `6502b4f9357b65ea8bca5a3be519f99908a118d9` | `17a515b1b3025b8f02c0f89ecf6133b22b7253af` | BYTE-IDENTICAL |

The TBFW fixture declares `SPECIFIED_NOT_EXECUTED` and 24 vectors. Byte identity proves fixture-copy equality only; it does not prove that the vectors ran, that a production witness exists, or that a Task effect was observed.

## Cross-repository CI limitation

Master_Brain PR #52 cross-repository conformance workflow run `49773842736` previously failed its explicit private Security Engine read-access preflight because GitHub Actions did not receive a usable `CROSS_REPO_READ_TOKEN`; downstream private checkouts and verifier jobs were skipped. Direct GitHub connector reads succeeded in this Stage 04 pass, but do not repair that CI credential boundary. Do not expose or request a token in this document.

## Final compatibility and trust conclusions

- Backend API v1.2.0 and Hub API v1.2.0 are source-contract aligned for the inspected fields and behaviors; deployment identity remains UNKNOWN.
- Hub Data Contract v1.2.1 is a separate local Memory/Dedup contract, not a competing Backend schema.
- The four-repository manifest and selected MBREG1/TBFW fixture copies are source-pinned; the selected fixture blobs are byte-identical.
- Security Engine Witness parity and TBFW are different trust purposes from Task-effect observation.
- No cross-repository artifact, signature, fixture, or internal receipt supplies a qualified independent Task-effect witness.
- No trusted Task Terminal Receipt, Directory Terminal ACK, Registry resolution, or Scope Lock release is authorized by these findings.


## Chat-gpt stacked PR lineage — exact producer/consumer evidence

The current Chat-gpt PR chain was re-fetched:

| PR | Head SHA | Base SHA | Relationship |
|---|---|---|---|
| #706 — historical Registry reservation proof | `d2475e6d2bc2573cf324f2d2c43f273bd490ea07` | `7f30ea6121e0177a7398d689de314d4b2add8d0d` | Adds historical admission-reservation proof and tenant-scoped adapter |
| #708 — Phase 02 terminalization proof integrity | `f42982c78035b5ae284f4fe905b3df6538554e77` | `d2475e6d2bc2573cf324f2d2c43f273bd490ea07` | Stacks directly on #706; adds Phase 02 terminalization contracts/audit |
| #709 — Phase 03 independent evidence audit | `eed57611a5b4401146961d84aaab854c424499b6` | `f42982c78035b5ae284f4fe905b3df6538554e77` | Stacks directly on #708; adds Phase 03 evidence qualification |

### PR #706 reservation proof boundary

At PR #706 HEAD:
- `registry-admission-reservation-assertion.js` verifies an Ed25519 assertion with exact tenant/project/task/admission/operation binding, claim generation, claim JTI, lease expiry, outbox identity, and Registry linkage/acceptance digests.
- `tenant-directory-adapter.js` exposes `getHistoricalReservationProof` and binds all calls to the selected tenant.
- This is historical **admission reservation** provenance. It does not assert that a Task executed or that an external effect occurred.

### PR #708 terminalization producer/consumer facts

At PR #708 HEAD `f42982c78035b5ae284f4fe905b3df6538554e77`:
- `getTerminalTaskReceipt` reconstructs a digest projection from Task, Admission Receipt, and Completion Review records. The Phase 02 spec explicitly says there is no separate immutable signed Ledger Terminal Receipt row/event.
- Directory `getRegistryOperationReceipt` returns `terminal: false` and `sourceLedgerReceiptDigest: null`.
- Historical reservation proof is not a Directory Terminal ACK.
- The Directory Terminal ACK specification is unimplemented.
- Registry's legacy positive path can be satisfied by synthetic upstream status objects; this is a test/consumer mismatch, not proof of a real signed ACK.
- The Artifact Verifier contract states that the independent verifier is NOT IMPLEMENTED / UNVERIFIED and preserves `ARTIFACT_VERIFICATION_UNAVAILABLE`.

### Consequence for Stage 04

The #706 reservation proof strengthens admission lineage and claim binding but does not close the Phase 02 terminal receipt/ACK gap. PR #708 explicitly preserves that gap. PR #709's Stage 04 finding is therefore consistent with the stacked source lineage: there is no independently observed external Task effect, no independent Artifact Verifier, no signed Ledger Terminal Receipt, and no Directory Terminal ACK in the inspected candidate chain.


## Live stacked-PR reconciliation — 2026-12-16, exact metadata snapshot

This section supersedes only the live PR identity rows above. Earlier SHA values remain historical audit references and must not be interpreted as current branch heads.

| Repository | PR | Current exact HEAD | Current exact BASE | Live state |
|---|---:|---|---|---|
| Master_Brain | #55 | `396d545a1353417c2661b3af3cffb66dfce7cbd9` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT / UNMERGED |
| Master_Brain | #21 | `1e693fca2824b90e64d470b5190321a45710c058` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT / UNMERGED |
| Master_Brain | #52 | `d8a823a852fd66ba23a1e9203ec1256aab55b44e` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT / UNMERGED |
| Master-Brain-MCP-Hub | #76 | `3bfbaff21089b09aa425736c17c3e37ad5b5610d` | `b582139d56648601ecb8ac276cc3f5a776038613` | OPEN / DRAFT / UNMERGED |
| Chat-gpt | #706 | `3ef9d7b70722ba2cb0debfd17306bfb8c6b4b3b7` | `7f30ea6121e0177a7398d689de314d4b2add8d0d` | OPEN / DRAFT / UNMERGED |
| Chat-gpt | #708 | `330c2b027dc8ea9e018d85011298b877d5cc0c31` | `3ef9d7b70722ba2cb0debfd17306bfb8c6b4b3b7` | OPEN / DRAFT / UNMERGED |
| Chat-gpt | #709 | `5dbc3e4fff4615718ea7a7ebc691314849312d84` | `330c2b027dc8ea9e018d85011298b877d5cc0c31` | OPEN / DRAFT / UNMERGED |
| master-brain-security-engine | #30 | `890af421d10d6ea9a3e3f466c2e3919caf1a9438` | `1b41fe87fed8dc5341140f4c8c7cc38de72db945` | OPEN / DRAFT / UNMERGED |

### Updated PR #706 source and test assessment

The live PR #706 head is now `3ef9d7b70722ba2cb0debfd17306bfb8c6b4b3b7`, not the historical `d2475e6...` snapshot cited in earlier sections. The current PR diff contains 12 paths, including runtime code, direct Durable Object tests, assertion tests, adapter tests, Gitleaks allowlist/scan orchestration changes, and a Gitleaks triage note. It is not a documentation-only change.

At this exact HEAD:
- The implementation exposes `getRegistryAdmissionReservation({ admissionId, tenantId })`.
- The lookup enforces an exact two-field input shape and requires the named Durable Object namespace to match `tenantId`.
- It reconstructs the reservation linkage from persisted rows, validates root operation, outbox, attempt, acceptance event, audit event and claim event relationships, then verifies the historical signed reservation assertion at the persisted `reserved_at` timestamp.
- The Cloudflare Durable Object test directly calls `getRegistryAdmissionReservation` after the original claim lease expires and asserts the returned scope and linkage fields.
- Additional direct tests cover missing records, namespace mismatch, tampering/append-only behavior, missing key status and verify-only historical key handling.

This closes the earlier *test-coverage observation* that the historical lookup path had no direct DO test in the then-inspected snapshot. It does **not** close Task-effect evidence, Terminal Receipt, Directory Terminal ACK, Artifact read-back, or Registry terminalization gaps. The lookup is still an admission-reservation provenance proof.

### Exact-head PR #706 CI disposition

The exact-head check-run set for `3ef9d7b70722ba2cb0debfd17306bfb8c6b4b3b7` reports:
- `test`: SUCCESS.
- `Gitleaks PR diff and all fetched refs`: SUCCESS.
- `allowlist-integrity`: SUCCESS.
- `Gitar`: SUCCESS.
- `SonarCloud Code Analysis`: FAILURE.
- `post-deploy-staging-smoke`: SKIPPED.

Therefore PR #706 is **not clean / not merge-ready** at this snapshot. The SonarCloud failure remains unresolved; no inference is made about its root cause without the check's diagnostic output. A skipped staging smoke is not a deployment verification.

### Stacked lineage at the current heads

The live ancestry is exact and contiguous:
`#706 3ef9d7b...` → `#708 330c2b0...` → `#709 5dbc3e4...`.

The #706-to-parent comparison confirms 16 commits ahead and 0 behind. PR #708's base is exactly the current #706 head; PR #709's base is exactly the current #708 head. This establishes branch ancestry only; it does not confer acceptance on any upstream PR.

### Required follow-up

1. Diagnose and resolve the PR #706 SonarCloud failure without weakening the quality gate or Gitleaks policy.
2. Re-run all affected exact-head checks after any repair.
3. Keep the #706 historical reservation proof classified as admission provenance only.
4. Preserve Phase 02 terminalization fail-closed behavior and Phase 03 BLOCKED disposition until a qualified external Task-effect source and independent Artifact read-back verifier are demonstrated.
5. Keep all PRs Draft/Open; no merge, deploy, Main or Production mutation is authorized by this reconciliation.


### PR #706 historical-key verification reproducibility finding

A targeted source read at PR #706 HEAD `3ef9d7b70722ba2cb0debfd17306bfb8c6b4b3b7` inspected:
- `cloud-engineering-connector/identity/tenant-directory.js`, method `getRegistryAdmissionReservation`;
- `cloud-engineering-connector/identity/registry-admission-reservation-assertion.js`, helper `verifyRegistryAdmissionReservationAssertionWithPolicy`.

The Directory method passes the persisted `reserved_at` value to `verifyHistoricalRegistryAdmissionReservationAssertion`. However, the helper's `historicalVerifyOnlyStatus` predicate also reads `Date.now()` when bounding `status.verifyOnlyUntil` against `MAX_VERIFY_ONLY_GRACE_MS`. Therefore the verification result is not solely a function of the persisted reservation and explicit event-time input: it also depends on the wall clock at verification time.

This is a **determinism / policy-explicitness finding**, not evidence of signature forgery. The current policy may intentionally impose a finite historical verification window, but that semantic is not yet demonstrated as a versioned, explicit policy contract with boundary tests.

Required resolution before treating historical verification as reproducible:
1. Define separately the event-time rule (whether the assertion was valid when reserved) and evaluation-time rule (whether policy permits verification now).
2. Make the evaluation clock an explicit input to the policy decision, or use an immutable versioned key-policy snapshot captured with the reservation.
3. Specify what happens after verify-only grace expiry: permanently unverifiable, archived-key verification, or another explicit state. Do not silently reinterpret expired history as an invalid original event.
4. Add deterministic tests with injected evaluation time at: just before expiry, exactly at expiry, just after expiry, and beyond the maximum permitted grace.
5. Preserve fail-closed behavior when the required key-policy snapshot or historical trust evidence is absent.

No code in PR #706 was changed by this Phase 03 documentation update. The finding is open and must not be represented as fixed.


## Live cross-repository authorization and CI state — 2026-12-17

This section is the current cross-repository snapshot. Older PR/commit SHAs and workflow IDs above remain historical evidence only.

| Repository | PR / exact HEAD | Current scope and result | Integration disposition |
|---|---|---|---|
| Master_Brain | #2 — `fa99a5e662d8c6d903296af4ee670beb4131df6a` | Backend release-gate candidate; inspected `infra/src/auth.js`, `infra/src/index.js`, and `infra/init.sql` still use one shared Bearer token and do not establish an authenticated end-user principal or tenant/project SQL isolation. Exact-head Runtime Build/Contract CI passes, but Production Readiness/Production Gate fail because the checklist parser reports 0 complete / 120 open requirements (run `47393252340`; `47393252570`). | OPEN / DRAFT; multi-tenant authorization NOT ESTABLISHED. |
| Master_Brain | #17 — `75353a557e11e072ae5a6ed92863adb4cd1398a7` | Tenant authorization ADR, documentation only. TenantDirectory is accepted as the canonical membership/policy reference, but not production truth or an independent identity authority. Human/workload issuer, project permission model, DB isolation, revocation/key lifecycle remain unresolved. | OPEN / DRAFT; no runtime auth change. |
| Master_Brain | #19 — `029cafd87d3f25e7dcfe06d076059fde7d48bb5a` | Security audit logging for authentication/rate-limit failures. Does not add principal provenance, tenant membership validation, or receiver-side tenant isolation. | OPEN / DRAFT; useful audit hardening, not tenant authorization. |
| Master_Brain | #21 — `1e693fca2824b90e64d470b5190321a45710c058` | Backend API/data contract and source-drift checks. | OPEN / DRAFT; contract alignment does not prove auth enforcement. |
| Master_Brain | #52 — `00175572236f747dca82bc24a590f0461a98a623` | Cross-repository conformance gate. PR Quality Checks, Quality Gate and Runtime Build/Contract CI pass; Cross-Repository Conformance Gate fails in run `49878319171`, job `153707037669`. | OPEN / DRAFT; exact failure: `CROSS_REPO_READ_TOKEN is missing or empty`; private Security Engine checkout/verifier jobs are blocked. |
| Master-Brain-MCP-Hub | #54 | CLOSED / NOT MERGED | Historical Backend candidate integration workflow; no longer an active PR. |
| Master-Brain-MCP-Hub | #76 — `65197d7bc4f84768dcd84446a0a9bcc8e750036f` | BrainStats empty-store nullability contract fix. | OPEN / DRAFT; does not yet transmit or validate tenant authorization assertions. |
| master-brain-security-engine | #30 — `890af421d10d6ea9a3e3f466c2e3919caf1a9438` | MBREG1 Python/JavaScript Witness parity candidate. | OPEN / DRAFT; not a Task-effect observer or tenant identity provider. |

### Authorization boundary decision and remaining proof obligations

- **Accepted design reference:** TenantDirectory is the canonical reference for tenant membership and policy authorization. This is not a claim that the current TenantDirectory deployment is production truth or an independent identity authority.
- **Principal provenance remains UNKNOWN:** the inspected Backend still maps a shared bearer to workload/service access; it does not prove a human principal. A client-supplied `source.user_id` remains metadata, not identity.
- **Receiver-side enforcement remains absent/unqualified:** Backend must verify a signed, short-lived, audience-limited assertion, resolve the effective principal and membership, and enforce tenant/project scope in every query/write/receipt transaction.
- **Cross-repository CI remains blocked:** direct connector reads do not repair the missing GitHub Actions `CROSS_REPO_READ_TOKEN` boundary. The token must be a repository-scoped read-only credential for the private Security Engine repository; no token value is included here.


- The Backend PR #2 Production checklist is intentionally still a blocker: 0/120 requirements are complete at the inspected head. Do not mark requirements complete or weaken the gate to obtain a green status. The parser also flags a non-checklist "Response Format" line, which should be handled separately from the 120 real open tasks.
- PR #19's exact-head CI succeeds, but its five-file change adds security audit metadata only; it does not change the shared-token principal model.


## Exact-head source proof and full-history refresh — 2026-12-17

### Backend principal/tenant authorization source proof

Master_Brain PR #2 was inspected at exact head `fa99a5e662d8c6d903296af4ee670beb4131df6a`:

**Default-main snapshot evidence only (not the current PR #715 base):**

| Source | Exact blob | Verified observation |
|---|---|---|
| `infra/src/auth.js` | `c0ebe53e86a45e0479a37bc375878becb7d1d6d9` | One configured `API_TOKEN` is compared with the Bearer token; no authenticated principal, issuer, audience, tenant, project or scope is produced. |
| `infra/src/index.js` | `d3cb6c62398e2998b2566454b4be8880dbbe5573` | The single middleware is built from `process.env.API_TOKEN`. `source.user_id` is merely an allowed request-body metadata field. |
| `infra/init.sql` | `8aeb9cc9ff6828e42633b4afbfe73cbe3434be85` | `brain_entries` has no tenant/project columns or tenant/project foreign-key isolation in the inspected schema. |
| `infra/test/auth.test.js` | `75dedc45da46a6037b41b3b8861a190ec650f45e` | Tests validate shared-token presence/format/startup/log redaction; they do not prove principal provenance, membership, project authorization or cross-tenant isolation. |

A dedicated atomic repair contract has been added to this PR's evidence set: `BACKEND_PRINCIPAL_TENANT_AUTHORIZATION_ATOMIC_REPAIR.md`. It is a design/evidence artifact only; no Backend runtime code or migration was changed.

### PR #715 Full History Secret Scan

Exact scanned candidate: `7e0009bdf9fdb0ad142ae4236c5d9d9bfff4e27e`  
Workflow run: `49919485218`; job: `153853989917`; conclusion: `success`.

- Git object audit: 10,222 commits, 238 merge commits, 237 eligible merge commits.
- Merge-resolution scan: `status=complete covered=238 eligible=237 unsupported=0 unscanned=0`.
- Gitleaks v8.30.1 full-history scan: 9,877 commits scanned; `no leaks found`.
- Full-history baseline: `PASS`.
- Allowlist necessity remains `UNKNOWN`: the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix are still not implemented. The successful baseline scan is not an allowlist-necessity PASS.

The scan result applies to the scanned SHA above. Subsequent documentation commits require a fresh exact-head scan before claiming that same status for the new head.

### Current cross-repository CI blocker

Master_Brain PR #52:
- Unit conformance job: success.
- Cross-repository conformance job: failure because `CROSS_REPO_READ_TOKEN` is missing or empty.
- Private Security Engine checkout/verifier jobs therefore remain blocked. Direct repository inspection by a connected tool does not satisfy the GitHub Actions credential boundary.



## MCP Hub and Security Engine exact-head refresh — 2026-12-17

| Repository / PR | Exact HEAD / status | Exact-head CI | Bounded interpretation |
|---|---|---|---|
| MCP Hub #50 | `0d57556ce7110d0d81a449a0e260c67c56a177eb`; CLOSED / MERGED | Hub-to-pinned-Backend integration and Hub CI both PASS | Existing merged integration baseline; does not prove tenant identity or independent Task-effect verification. |
| MCP Hub #54 | `7ec71e1538de83d657a9ef645892ec45c33a55f2`; CLOSED / NOT MERGED | Hub-to-pinned-Backend integration and Hub CI both PASS | Closed candidate; not an active integration PR. |
| MCP Hub #76 | `65197d7bc4f84768dcd84446a0a9bcc8e750036f`; OPEN / DRAFT / NOT MERGED; 7 files | 8 jobs PASS, including backend contract integration, Node 22/24/26 quality, audit, runtime consistency, DNS classification, and P1 integration release gate | Code-bearing change: BrainStats empty-store `lastUpdated: null` contract, typed client, contract assertion, integration tests; also SQLite legacy-writer UNKNOWN quarantine hardening. Useful contract/data-integrity hardening, not tenant authorization or Task-effect Witness. |
| Security Engine #30 | `890af421d10d6ea9a3e3f466c2e3919caf1a9438`; OPEN / DRAFT / NOT MERGED | Security Engine CI and MBREG1 cross-language parity both PASS | Witness parity candidate; no proof of a provider-backed external Task-effect observer or separate Artifact Authority. |

PR #50 and #54 are closed in the current live repository state; PR #76 is the active MCP Hub candidate. The earlier merged #50 baseline and current #76 changes must not be conflated. The exact-head PR #76 tests establish the nullability/contract and SQLite writer behaviors covered by those tests only; they do not prove the entire Hub↔Backend deployment or production trust chain.


### TenantDirectory and Task Admission — default Main versus integrated Phase 02 candidate

The earlier repository-name/code-search discovery was incomplete: GitHub code-search indexing was unavailable for the connected repositories, so empty code-search results were not valid evidence of absence. A recursive Git tree inspection located the implementation in `mohammadrezayaghoobi123-dev/Chat-gpt`.

Two different source baselines must be distinguished:
- Default `main`: `Chat-gpt/main@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` (tree `cdd4907fcf285fb011b2e2c3ca4e4b6731e9d04f`), an older snapshot with the TenantDirectory membership/policy module and a standalone, not-yet-wired admission grant codec.
- Current Phase 02 integration parent of PR #715: `Chat-gpt/security/registry-public-jwk-db-guard-v19-20261217@18e9ba9bbe85d06939c9a1c811738ed2545e5c25`, descended from the PR #683 Scheduler/Directory/Ledger admission work and subsequent Registry/terminalization hardening. PR #715 is based on this exact branch head.

| Source | Exact blob | Verified observation |
|---|---|---|
| `cloud-engineering-connector/identity/tenant-directory.js` | `2551e635a9189702dd5dfadabef62e783ee15571` | Durable Object membership/policy store; tenant-scoped membership, project rules, append-only audit events, versioning and policy-scope epochs; absent membership/policy defaults to deny. |
| `cloud-engineering-connector/identity/tenant-directory-adapter.js` | `a0efff296235b6b52ab6fcd568f1f0858744b84b` | Binds adapter calls to a selected tenant Durable Object ID and rejects tenant-scope mismatch. |
| `cloud-engineering-connector/identity/tenant-directory-assertion.js` | `a97a1504b6bed1d1a6fbc1548d5ba0462ee1bc3f` | Verifies short-lived, tenant/operation/target-bound admin provisioning assertions; this is a provisioning trust path, not proof of an independent human identity provider. |
| `cloud-engineering-connector/identity/tenant-context.js` | `e37f6db402505f028f367f15294b72d4ccc876f9` | Creates opaque authenticated-principal and verified-tenant-context objects; validates active membership and project-policy decision scope. |
| `cloud-engineering-connector/worker.js` | `8911b4fc7df279ecbea7689506e0f814b2414dff` | `create_change_pr` requires the shared-MCP-Bearer service principal and then performs TenantDirectory membership plus `project.create_pr` authorization before GitHub API calls. |
| `cloud-engineering-connector/orchestrator-ledger.js` | `35662c3f39440e5bf3bcde0e7066100b5babc25d` | **Older default-Main snapshot only** (`main@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`): `createTask` has no `directoryReceipt` or `admissionGrant` inputs. This is not the current integrated candidate; see the exact PR #715 base row below (`afca06e4...`), where grant verification and atomic persistence are present. |
| `cloud-engineering-connector/orchestrator-admission.js` | `7fb085205b1d6ed39208e855b94e800ab7d74670` | Standalone Ed25519 Task Admission grant codec/signature helper. Claims bind principal, tenant, project, Task, task digest, idempotency digest, input hash, membership/version, policy epoch/rule version/decision ID, admission ID and JTI; issuer/audience are `tenant-directory` → `orchestrator-ledger`; maximum grant lifetime is 300 seconds. The claim set has no explicit policy `action` field. |
| `cloud-engineering-connector/test/orchestrator-admission.test.js` | `a67d99b2f8170553295b648ed3a0bd04a60fd17e` | Node unit tests cover canonical Task normalization, Ed25519 issuance/verification, tamper rejection, scope/digest substitution, expiry, unknown key IDs, malformed key rings/JWKs. These are codec tests, not TenantDirectory-to-Ledger integration or replay/transaction race tests. |
| `cloud-engineering-connector/wrangler.toml` | `29017471a2589d8dfae43318df1dc39418c57d9a` | Source config declares both `TENANT_DIRECTORY` and `ORCHESTRATOR_LEDGER` Durable Object bindings and SQLite exports in production and staging configuration. |

**Default-main disposition:** TenantDirectory implementation is LOCATED in the Chat-gpt Worker codebase and source-wired for the `create_change_pr` project operation on this older Main snapshot. That snapshot does not contain the later integrated Task Admission path. The current PR #715 base has the separate, more advanced integration documented below. Neither source snapshot proves independent administrative identity authority or live deployment.

**Corrected root disposition:** the “not wired” finding applies only to the older default `main` snapshot above. It does **not** apply to the current PR #715 base. At exact base `18e9ba9...`, the integrated Scheduler → Directory Signer → Platform Admission Signer → Ledger path is present in source. The earlier conclusion that Task Admission was disconnected has therefore been superseded for the current integration branch. This source-level integration is not yet a deployed or operationally accepted system.

**Deployment caveat:** the source Wrangler configuration is not proof of deployed bindings. The read-only Cloudflare inventory recorded on 2026-12-17 reported no `ORCHESTRATOR_LEDGER` binding on the inspected deployed `chat-gpt111` and staging Worker scripts. Treat source/deployment divergence as a separate unresolved release blocker until rechecked against exact live script versions.

**Remaining qualification gates for the integrated candidate:** (1) establish whether the shared `service:shared-mcp-bearer` principal is an intentional service-only identity or whether end-user identity and attribution are required; the present `task_submit` path authenticates this shared service principal, not a distinct human principal; (2) complete the outstanding 41-path #603/#683 semantic review and retain the #683 Ledger v31/Registry-bound lineage; (3) verify key custody, rotation, administrative separation, and revocation semantics across the Scheduler, Directory Signer, Admission Signer, and Ledger; (4) run/inspect hostile cross-service replay, stale membership, key rollback, crash-after-signing, idempotency and partial-failure tests on the exact candidate HEAD; (5) reconcile source Wrangler bindings and separate service scripts with live Cloudflare deployment metadata; the 2026-12-17 read-only inventory did not show the `ORCHESTRATOR_LEDGER` binding on the inspected deployed `chat-gpt111` and staging scripts, and staging post-deploy smoke was skipped; (6) qualify external Task-effect observation and independent Artifact Authority separately — Task Admission does not prove execution effects. No implementation or deployment is implied by this evidence update.


### Integrated Task Admission proof at the exact PR #715 base

The following source blobs were re-read at `security/registry-public-jwk-db-guard-v19-20261217` (exact base HEAD `18e9ba9bbe85d06939c9a1c811738ed2545e5c25`):

| Source | Blob SHA | Verified behavior |
|---|---|---|
| `cloud-engineering-connector/worker.js` | `d42fb8ab836db6611bb3006374db2303f5907034` | `task_submit` authenticates the shared service principal, resolves tenant membership, authorizes `task.create`, signs the private Scheduler-intake HMAC, and submits an intent. It returns `intent_accepted` with `task_created:false`; it does not claim synchronous Task creation. |
| `cloud-engineering-connector/identity/oauth-provider.js` | `a05ae52df029e3d4e6644a4c21e1470086248ec7` | OAuth 2.1 provider factory exists, but its default `/authorize` handler returns HTTP 503; source comment says upstream OIDC is not implemented/verified. |
| `cloud-engineering-connector/index.js` | `42d940a0fb2f11ded79ab2897731650d16ddbcb9` | Exports `worker.js` directly; it does not construct or wrap the Worker with `createOAuthProvider`. The OAuth module is not wired into the production entrypoint. |
| `cloud-engineering-connector/test/oauth-provider.test.js` | `f13e5f0da3fe748633762825d788a365a27b7528` | Tests OAuth metadata, PKCE and token validation at module level; does not establish a configured upstream OIDC login flow or production entrypoint wiring. |
| `cloud-engineering-connector/platform-admission-scheduler/worker.js` | `a1a0f81492fb0b70fa69e59700f60d1cbdc4f758` | Scheduled queue worker claims durable intents, asks Ledger to prepare Registry claims where required, obtains Directory proof, requests an Admission Grant, and calls `Ledger.createTask` with the Scheduler assertion, Directory receipt and grant. |
| `cloud-engineering-connector/platform-admission-directory-signer/worker.js` | `287ebe939c47097409b9a454880d37a19e0db81e` | Verifies Scheduler assertion; checks active membership and project action; validates exact Registry claim, acceptance receipt and persisted reservation when applicable; signs a short-lived Directory receipt. |
| `cloud-engineering-connector/platform-admission-signer/worker.js` | `0a029a0180770889664f06009cb629ed8e29b5c2` | Verifies Scheduler and Directory proofs; issues an Ed25519 Platform Admission Grant; observes keyset versions/fingerprints and consumes grant/scheduler/directory JTIs through its issuance registry. |
| `cloud-engineering-connector/orchestrator-admission.js` | `c8f86379455d012e50166641f4b05164a6eba9d2` | Canonical request/grant digests, exact proof binding, explicit `action`, optional Registry linkage digest, and signature verification contract. This is materially more complete than the default-main blob recorded above. |
| `cloud-engineering-connector/orchestrator-ledger.js` | `afca06e4b5e1717212c6099c648110493a421ae7` | `createTask` requires grant + Scheduler assertion + Directory receipt; verifies the grant against public keys and keyset policy; rechecks expiry at transaction boundary; atomically inserts Task, immutable Admission Receipt, claim candidate and Outbox event, with grant replay/idempotency checks. |
| `cloud-engineering-connector/identity/tenant-directory.js` | `596993fde4a1ec63a5766195581729793b4369cf` | Includes Registry claim/reservation history and v19 public-JWK database guard in this candidate lineage. |
| `cloud-engineering-connector/wrangler.toml` | `8d222e968bda6a7a2df2f3ec13a27bb6cc2c5d8f` | Declares Ledger and TenantDirectory Durable Object bindings and separate Scheduler/Admission Signer service bindings for source configuration; staging bindings/services are also declared. |
| `platform-admission-scheduler/wrangler.toml` | `628ba21f03b3c77b411b7a3daa3f5209aca19a00` | Declares cron-driven Scheduler, durable intent queue, Directory Signer service, Admission Signer service and cross-script Ledger binding. |
| `platform-admission-directory-signer/wrangler.toml` | `9cf2d5af2c23c55fb352a38dbe134af38c1c2181` | Directory Signer is a separate Worker script with TenantDirectory binding; staging uses corresponding staging script/namespace. |
| `platform-admission-signer/wrangler.toml` | `1193dabead270338d064038503ba0a6bccd277f4` | Admission Signer is a separate Worker script with its own SQLite issuance registry; staging script/namespace is separately declared. |

**Verification lineage:** PR #683 exact HEAD `8440c484f0e7f3ed599561228c6209e50be4477d` had Cloud Engineering Connector CI, Full History Secret Scan and Gitleaks Allowlist Integrity all SUCCESS. The descendant PR #712 exact base HEAD `18e9ba9bbe85d06939c9a1c811738ed2545e5c25` had Cloud Engineering Connector CI run `49915680238` SUCCESS and Full History Secret Scan run `49915680223` SUCCESS. PR #712 staging post-deploy smoke was SKIPPED. These are source/test/security checks, not live deployment or runtime-effect proof.

**Review boundary:** PR #705's 41-path reconciliation document records `KEEP_683` for Ledger authority, admission contract and Directory Signer lineage, but explicitly states its review is only a first atomic inspection and not a completed semantic review of all 41 shared paths. Preserve that limitation.

**Identity caveat:** the top-level `task_submit` path requires `service:shared-mcp-bearer` (type `service`) and uses that principal for membership/policy evaluation. `tenant-context.js` can derive an OIDC human principal from a trusted authenticator, but the actual Worker uses only the shared `MCP_AUTH_TOKEN` adapter. `oauth-provider.js` returns 503 for interactive authorization until upstream OIDC is implemented, and `index.js` does not wire that provider into the production entrypoint. Therefore no individual end-user principal, attribution or per-user revocation is operationally available in this candidate. This is an explicit identity-boundary blocker if user-level identity is required.

**Deployment caveat:** source Wrangler service/DO bindings are not deployment evidence. The 2026-12-17 read-only Cloudflare inventory reported three deployed Worker scripts and no `ORCHESTRATOR_LEDGER` binding on the inspected `chat-gpt111` and staging scripts; staging post-deploy smoke was skipped. The integrated admission chain remains source/test qualified only, not live-operationally qualified.


**Exact deployed Cloudflare topology check (read-only, 2026-12-16 23:40–23:41 UTC):**
- Cloudflare account script inventory returned exactly three deployed Worker scripts: `chat-gpt111`, `chat-gpt111-staging`, and `master-brain-cloud-agent`.
- The production `chat-gpt111` diagram's deployed-bindings coverage was complete and showed no Durable Object, KV, or service binding for the integrated Task Admission path. Its active deployment was `8ba62286-395e-4082-9d69-29e40c4e9f09`, version `b4667a11-aa74-49ca-8d29-2f7b62608de0` at 100%.
- The `chat-gpt111-staging` diagram showed only its existing WriteControl Durable Object and rate limiter; no Ledger, TenantDirectory, Scheduler queue, or Admission Signer service. Its active deployment was `ea057836-238f-49e1-87e0-455fe01f0913`, version `2a3283f0-f443-4d51-885c-e30e4ff7434a` at 100%.
- The deployed `master-brain-cloud-agent` has its own AI and AgentBudget/AgentSession resources, but no outgoing service connection to `chat-gpt111` or the admission services.
- The separate Scheduler, Directory Signer, and Admission Signer Workers declared in the candidate Wrangler files were not present in the account's deployed script inventory at the time of this check.

**Operational conclusion:** the integrated Task Admission code is present and CI-tested in the PR #712 ancestor, but it is not deployed in the inspected Cloudflare account. The deployed Master Brain Cloud Agent is a separate runtime, not a live bridge to the Chat-gpt Task Admission chain. No deployment, resource creation, secret provisioning, or production mutation was performed.


### Backend API contract v1.2.0 ↔ MCP Hub PR #76 lineage

- Backend PR #21 is OPEN / DRAFT at `1e693fca2824b90e64d470b5190321a45710c058`, branch `fix/brain-api-contract-align-implementation-20261211`, base `489d086d38f46165084c7c6b5bf918be83f9fa0a`.
- PR #21 changes the API/Data contract documents and adds source-drift tests; its declared implementation baseline remains Backend Main at `489d086d38f46165084c7c6b5bf918be83f9fa0a`. It does not implement a new identity or tenant boundary.
- PR #21 exact-head Quality Gate, org-policy-enforce, PR Quality Checks, and Runtime Build and Contract CI all PASS.
- MCP Hub PR #76 branch name exactly matches the condition in its integration workflow that pins Backend PR #21 HEAD `1e693fca...`; its integration suite therefore tests the Hub candidate against that documentation/source-drift candidate, not an arbitrary latest Backend branch.
- PR #76 exact-head 8-job CI passes, including `integration-backend-contract` and `integration-contract-runtime-consistency`.
- This establishes a useful, pinned API contract lineage for the tested behaviors (including empty-store `BrainStats.lastUpdated: null`). It does **not** establish deployed compatibility, tenant identity, tenant/project SQL isolation, Task admission, Task-effect observation, or Artifact Authority independence.

