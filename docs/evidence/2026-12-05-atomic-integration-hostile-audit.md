# Atomic Integration v2 — Hostile PR Topology and Contract Audit

> **Historical evidence notice (2026-12-07):** This file records a prior source/PR snapshot. Owner decision MB-DEC-009 preserves OpenClaw as an optional, deferred runtime adapter; no active runtime or reliable access is established. References below remain historical evidence and do not imply a critical-path dependency, active connection, credential, or activation authorization.


- Observation date: 2026-12-05
- Audit branch: `integration/atomic-integration-v2-20261205`
- Scope: read-only GitHub inspection of open PR metadata, selected PR bodies, dependency declarations, and exact refs.
- Safety: no source code, main branch, Production, Cloudflare resource, secret, schema, live data, or deployment was changed by this audit.
- Evidence limitation: this is a targeted hostile audit, not a complete source-code review of every open PR or every workflow job.

## 1. Ref baseline

The four `main` refs observed during this audit match the snapshot in the Atomic Integration v2 baseline:

| Repository | Main SHA |
|---|---|
| `Chat-gpt` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` |
| `Master_Brain` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` |
| `Master-Brain-MCP-Hub` | `07c0a5c392a50fbd1b4adde93be033f406e76243` |
| `openclaw` | `2f5bb506ef61ab6e327df88133bfc68d95e0c90a` |

This establishes ref stability at observation time only; it does not establish source/runtime parity.

## 2. Open PR topology

All pages of the open-PR listing were retrieved for Chat-gpt. The other three repositories returned their complete current open-PR lists within one page.

| Repository | Open PRs | Draft PRs | Directly target main | Non-main base |
|---|---:|---:|---:|---:|
| Chat-gpt | 157 | 157 | 16 | 141 |
| Master_Brain | 3 | 3 | 2 | 1 |
| Master-Brain-MCP-Hub | 2 | 2 | 2 | 0 |
| openclaw | 4 | 4 | 2 | 2 |

### Interpretation

- No open PR is currently marked ready-for-review in these inventories.
- Chat-gpt has a large stacked-branch topology. A PR targeting another PR branch is not an independent merge candidate.
- Closed-but-unmerged parents, stale base SHAs, and branch dependency cycles/overlaps must be checked before any stack is treated as integrable.
- No bulk merge, mass retarget, rebase of shared branches, or branch deletion is authorized.

## 3. High-priority contradictions and blockers

### 3.1 Chat-gpt PR #557 — Task Admission implementation candidate

Observed live PR metadata:
- Current head SHA: `b32a6f4a0385a75dc323265b1957dd6fb82b4559`
- Base: `main` at `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`
- Draft / Open; GitHub reports mergeable=true.
- Live metadata reports 39 changed files, +7,934 / -395.

The PR description contains an older embedded “exact head” (`c32f0da418c17910e6cbae4807b125c6d86f8698`) and older change statistics (27 files, +2,619 / -313). This is a material provenance mismatch. The PR body also states that the end-to-end admission/start protocol is incomplete and remains Draft.

**Required repair:** refresh the PR evidence against the actual live head; do not rely on the stale body summary. Inspect the complete diff and exact-head CI before deciding whether this branch supersedes or conflicts with PR #426.

Classification: **DISPUTED** (PR body provenance conflicts with live PR metadata); integrated execution proof: **NOT ESTABLISHED**.

### 3.2 Chat-gpt PR #426 — tenant-bound Task Admission

Observed:
- Draft / Open.
- GitHub currently reports mergeable=false.
- It is a large implementation candidate (+4,962 / -67; 31 files).
- Its body describes TenantDirectory and Ledger as separate Durable Objects and correctly disclaims a cross-DO distributed transaction.

**Required repair:** do not merge or use as a stable integration pin while mergeability is false. Recompute its dependency/base relationship and compare implementation against #557 before selecting a canonical admission implementation. Two overlapping implementations must not be composed by PR title or description alone.

Classification: **BLOCKED** pending exact diff, dependency and workflow review.

### 3.3 Chat-gpt PR #425 — hybrid signer design

Observed:
- Draft / Open; GitHub reports mergeable=false.
- Its body records base SHA `919b19ca3d3887352cdef06b03c668ead04fbce7`, which is not the current Chat-gpt main SHA.
- It describes a separate signer Worker and explicitly states that signer deployment, Service Binding, secret presence, tenant namespaces, and rotation are not runtime-verified.

**Required repair:** treat it as stale-base design/implementation evidence, not a deployable signer. Reconcile its cryptographic/key-custody model against the currently selected Task Admission branch and obtain a fresh exact-head review before any key-related implementation.

Classification: **DISPUTED / STALE BASE**; signer runtime proof: **UNKNOWN**.

### 3.4 Master_Brain PR #17 and #19

- PR #17 is documentation-only and leaves identity issuer, project permission model, database isolation implementation, and signing-key custody unresolved.
- PR #19 describes security audit events and cites successful tests on source head `3d29028629bdf42552fcba7b72771dbcf5d6d27b`, while its current PR head is `5befeb7d08cc9c268e8025b8ff49d2c649268453`. The body says the latter is a documentation evidence refresh and that the tested source code is unchanged.
- PR #19 is stacked on Backend PR #2. It is not independently mergeable/releasable until its parent dependency is resolved.

**Required repair:** verify the exact parent/child diff and workflow run SHA links. Do not equate PR #19's green tests with a merged or released Backend contract.

Classification: PR #17 policy contract **PROVISIONAL**; PR #19 runtime tests **PROVISIONALLY SUPPORTED for the cited source SHA only**; stack release readiness **NOT ESTABLISHED**.

### 3.5 MCP Hub PR #54 — Backend integration candidate

PR #54 pins Backend PR #19 head `5befeb7d08cc9c268e8025b8ff49d2c649268453`, which itself depends on Backend PR #2. The PR description reports successful immutable-checkout BrainClient integration and Hub CI runs. It explicitly limits proof to the BrainEntry contract.

**Required repair:** preserve the narrow scope. This is not evidence for tenant isolation, semantic retrieval, Task Admission, lease fencing, Orchestrator-to-Backend handoff, OpenClaw executor authority, or Production operation. It remains Draft while its Backend dependency is unmerged.

Classification: **PROVISIONALLY SUPPORTED** for the described Hub↔Backend BrainEntry test only.

### 3.6 MCP Hub PR #55 — semantic-search mismatch

The PR documents a concrete contract contradiction:
- Hub schemas/descriptions advertise `semantic`.
- Backend route returns HTTP 501 `SEMANTIC_SEARCH_UNAVAILABLE`.
- Backend integration tests explicitly assert the 501 behavior.

No silent fallback to keyword/hybrid is acceptable. The owner must choose among narrowing the advertised capability, implementing semantic retrieval with full tenant/cost/quality controls, or keeping it explicitly unsupported and failing fast.

Classification: semantic retrieval capability **DISPUTED / NOT ESTABLISHED**; resolution **BLOCKED_PENDING_OWNER_DECISION**.

### 3.7 OpenClaw PR #4 and #5

- PR #4 is a large upstream synchronization candidate: 13,052 changed files, +633,507 / -246,178, based on upstream release commit `6a27c358fd6ccffdaa274b0760eb99085835b588`.
- Its own description says no exact-head hosted workflow evidence was observed and it was returned to Draft.
- PR #5 is test-only and stacks on PR #4's release-sync branch. It must not be treated as independently ready until the upstream synchronization candidate is validated.

**Required repair:** keep OpenClaw as a separate release unit. Require exact-SHA install/build/test and update/migration compatibility evidence before considering PR #4; validate PR #5 only against the exact release baseline after that. No local gateway or user device was changed.

Classification: upstream sync readiness **UNKNOWN / NOT ESTABLISHED**.

## 4. Owner decisions still blocking implementation

The following are distinct decisions; ADR-001 only resolved Backend tenancy.

1. Task Admission scope: tenant-scoped by default with a separately authorized platform-infrastructure principal, or platform-global Scheduler authority?
2. Signer custody: which isolated component/operator owns the signing private key, and how are rotation, revocation, recovery, and blast radius governed?
3. Optional OpenClaw adapter tenancy model: which identity and authorization boundary should it use? MB-DEC-009 preserves optional/deferred scope but does not approve activation.
4. Observation semantics: which clients must invoke `brain_observe`, and what constitutes an auditable coverage guarantee?
5. Semantic search: narrow the public contract, implement semantic retrieval, or explicitly disable/fail-fast until implemented?

No policy choice is inferred from PR implementation or descriptions.

## 5. Safe next execution sequence

1. Reconcile PR #557 and #426 into one canonical Task Admission candidate by comparing exact diffs and tests; do not combine duplicate implementations blindly.
2. Resolve signer custody and Task Admission scope before changing authority code or provisioning keys.
3. Validate Backend PR #2/#19 stack and tenant-isolation gap independently from the MCP Hub BrainEntry contract.
4. Resolve semantic-search capability mismatch explicitly; keep unsupported capability fail-fast.
5. Keep OpenClaw upstream sync isolated; prove release compatibility before porting executor adapter work.
6. Only after these gates, create small isolated implementation branches with Red → Green → Refactor evidence and exact-SHA hostile review.

## 6. Verification and limits

- This audit used GitHub PR metadata and selected PR descriptions; it did not inspect every changed source file in every PR.
- The PR #557 embedded SHA/statistics mismatch, PR #426 mergeability=false, PR #425 stale base, PR #54 dependency limitations, PR #55 semantic mismatch, and OpenClaw PR #4 CI evidence gap are direct findings from the retrieved PR records.
- No new source-code tests were run in this audit.
- No complete end-to-end test across all four repositories has been established.
- No main branch was modified; no PR was merged; no Production/Cloudflare/local OpenClaw action was performed.

Overall conclusion: **the project has useful candidate components and narrow integration proofs, but there is no evidence-backed single integrated release candidate yet.**


## Execution refresh — 2026-12-05T10:39:00+03:30

This addendum supersedes earlier PR-head/status observations where the live GitHub metadata below differs. All checks were read-only. No source, workflow, branch, PR, secret, Cloudflare resource, migration, or deployment was changed by the inspection.

### Atomic Integration v2 control PR

- PR #584 remains OPEN / DRAFT / unmerged; GitHub reports mergeable=true.
- Base: `main@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- Head: `integration/atomic-integration-v2-20261205@0e91b5dcb016947209be68f5f40f7efd35a2b002`.
- Four documentation/evidence files; 925 additions, zero deletions.
- Exact-head PR workflow lookup returned Full History Secret Scan run `47433534874`, SUCCESS. Its job `145392741789` completed all scan/coverage steps successfully.
- No Connector CI run or combined commit status was returned for this SHA. Overall PR CI is therefore UNKNOWN / incomplete, not PASS.
- No submitted review or inline review thread was returned for PR #584.
- The owner has approved Atomic Integration v2 for isolated implementation, while the four policy decisions listed below remain unresolved. Approval does not authorize main, Production, Cloudflare, migration, or cross-repository writes.

### Task Admission overlap — exact current heads

- PR #557: OPEN / DRAFT; head `b32a6f4a0385a75dc323265b1957dd6fb82b4559`, base `main@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; 39 files, +7,934 / -395; mergeable=true.
- PR #426: OPEN / DRAFT; head `7763485ade7818ce747e7438d7a9d685a043da55`, base `main@919b19ca3d3887352cdef06b03c668ead04fbce7`; 31 files, +4,962 / -67; mergeable=false.
- Compare #426 head to #557 head: DIVERGED, 265 commits ahead / 76 behind, common merge base `919b19ca3d3887352cdef06b03c668ead04fbce7`.
- Exact changed-file intersection contains 11 paths:
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-idempotency-scope.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js`
  - `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js`
  - `cloud-engineering-connector/identity/tenant-directory-adapter.js`
  - `cloud-engineering-connector/identity/tenant-directory.js`
  - `cloud-engineering-connector/orchestrator-admission.js`
  - `cloud-engineering-connector/orchestrator-ledger.js`
  - `cloud-engineering-connector/orchestrator-worker-identity.js`
  - `cloud-engineering-connector/package.json`
  - `cloud-engineering-connector/test/orchestrator-admission.test.js`
- Exact-head PR workflows for #557: Connector CI `47102891169` SUCCESS; Full History Secret Scan `47102891035` SUCCESS. The test job `144240958146` passed install, npm audit, tests, syntax, and Wrangler checks; staging smoke was SKIPPED.
- Exact-head PR workflows for #426: Connector CI `45388813956` SUCCESS; Full History Secret Scan `45388813975` SUCCESS. The test job `138426743335` passed install, npm audit, tests, syntax, and Wrangler checks; staging smoke was SKIPPED.
- Neither PR has submitted reviews or inline review threads. These CI results support each branch only at its own exact SHA; they do not prove a combined implementation.
- Source inspection confirms materially different designs: #557 adds an isolated admission-signer Worker and a separate 30-second execution-start permit path; #426 adds a Scheduled Workflow admission path and its own scheduler assertion mechanism. The overlapping TenantDirectory, Ledger, and admission modules cannot be combined by cherry-pick or PR order alone.

Classification: canonical Task Admission implementation remains DISPUTED / NOT SELECTED. No merge, cherry-pick, rebase, or code change is authorized until policy decisions and behavior-level reconciliation are complete.

### Revocation dependency refresh

- PR #575 remains OPEN / DRAFT with head `5525cd44979b67fc42a3a74575f8a8181c4cd954`.
- PR #578 remains OPEN / DRAFT, but current head is `241be44d34dd8cb503e35a680ab0983f60719500`, base branch `feat/atomic-membership-revocation-fence-20261204` at `a9e952a7e5d35bec822798dba658c65487f68ff3`, and GitHub reports mergeable=false.
- PR #578's base SHA does not equal current PR #575 head SHA. Its dependency is stale/misaligned.
- No workflow run was returned for the exact current #578 head. Prior green runs on `f9bb9bb...` do not validate `241be44...`.
- The two-phase protocol still lacks proven authenticated Ledger receipt finalization, crash-safe reconciliation, and complete execution-authority fencing.

Classification: Revocation implementation BLOCKED; exact-head CI UNKNOWN.

### Remaining owner decisions (not inferred)

1. Task Admission scope: tenant-scoped by default with a separately authorized platform-infrastructure principal, or platform-global Scheduler authority?
2. Signer custody: which isolated component/operator owns the signing private key, including rotation, revocation, recovery, and compromise response?
3. OpenClaw executor model: tenant-scoped first-class executor or separately approved single-tenant local executor?
4. Observation semantics: which clients must invoke `brain_observe`, and what constitutes an auditable coverage guarantee?

Backend tenancy is already owner-approved as Multi-Tenant with hybrid logical isolation and database-enforced defense in depth. Its implementation remains NOT ESTABLISHED and the Backend repository remains read-only in this program.

### Cross-repository current PR references

The following metadata was refreshed; repositories other than Chat-gpt remain read-only:

- Backend PR #2: OPEN / DRAFT, head `fa99a5e662d8c6d903296af4ee670beb4131df6a`, base `main@489d086d38f46165084c7b6c5bf918be83f9fa0a`.
- Backend PR #19: OPEN / DRAFT, head `5befeb7d08cc9c268e8025b8ff49d2c649268453`, base PR #2 head `fa99a5e...`.
- MCP Hub PR #54: OPEN / DRAFT, head `7ec71e1538de83d657a9ef645892ec45c33a55f2`, base `main@07c0a5c392a50fbd1b4adde93be033f406e76243`.
- MCP Hub PR #55: OPEN / DRAFT, head `82d6c64aeccdf892e1d52b852bfdacf22c027f75`, same main base; semantic search remains unsupported by the Backend (HTTP 501).
- OpenClaw PR #4: OPEN / DRAFT, head `6a27c358fd6ccffdaa274b0760eb99085835b588`, base `main@2f5bb506ef61ab6e327df88133bfc68d95e0c90a`.
- OpenClaw PR #5: OPEN / DRAFT, head `7043062c4542f13678d69e2a11ebf3d9bc5343a7`, base PR #4 head `6a27c358...`.

No cross-repository merge candidate is independently releasable from these metadata alone. The Backend PR stack and Hub contract mismatch remain separate critical gates; OpenClaw release-sync compatibility is a separate optional-adapter gate and is not on the critical path.

### Safe disposition

- Continue read-only reconciliation and internal hostile verification.
- Do not select or compose #557/#426 until Task Admission scope and signer custody are explicitly decided.
- Do not proceed with revocation integration from #578 until its base/head dependency is repaired on an isolated branch and exact-head workflows are available.
- Do not write to Backend, MCP Hub, or OpenClaw repositories.
- Do not treat source presence, branch mergeability, skipped staging smoke, or historical CI as runtime acceptance.



## Execution update — integration plan repair

- Observation date: 2026-12-05
- Updated plan: `docs/plans/2026-12-05-atomic-integration-v2.md`
- Plan commit: `57ecd4055940554ddf05c5b8bc5139dd2a77b1fb`
- Verified plan blob SHA: `03731280dab32368e517eb2ebdbdd7beff07ba08`
- Verification: the updated file was fetched again from the isolated branch; the mandatory cross-repository integration execution contract is present and the stale conditional single-tenant implementation path is absent.
- The plan now explicitly requires one exact SHA per repository, versioned producer/consumer contracts, resolved dependency/file-overlap topology, exact-SHA positive and negative tests, hostile review, rollback evidence, and separate release authorization.
- The accepted ADR-001 Multi-Tenant Backend decision is now normative in Task 4; changing back to single-tenant requires a new explicit owner decision and superseding ADR.
- Current PR #584 metadata after this commit: OPEN / DRAFT / unmerged; base remains `main@c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`; head is `57ecd4055940554ddf05c5b8bc5139dd2a77b1fb`; 4 changed files; 1,062 additions; 0 deletions.
- Exact-head PR workflow lookup returned Full History Secret Scan run `47493698623` in QUEUED state. No Connector CI run and no combined status were returned. CI disposition: UNKNOWN / INCOMPLETE until exact-head workflows finish.
- No submitted review or inline review thread has been established for PR #584.
- This is a plan/evidence repair only. No runtime source, other repository, main branch, Cloudflare resource, secret, database, migration, local OpenClaw runtime, or deployment was changed.
- No cross-repository implementation has yet been executed. Backend, MCP Hub, and OpenClaw remain read-only in this execution; source implementation is blocked by unresolved authority decisions and repository-specific branch scoping.


## Owner decision update — ADR-002 Platform-global Task Admission

- Date: 2026-12-05.
- Owner direction: option 2 selected — platform-global Scheduler authority.
- Recorded plan commit: `0bb53dfa7a0ae882cb667e0839ef9b17e5e2300e`.
- Plan blob SHA: `cedb2c6e3d67e288369d6c338ef58a34a7373f03`.
- Interpretation: platform-global is control-plane authority scope only. It is not unrestricted data-plane access, a broad bearer credential, or permission to bypass tenant/project isolation, TenantDirectory policy, quotas, revocation, or audit.
- Mandatory proof binding: tenant, project, task, canonical task digest, operation/resource digest, issuer/key identity, policy decision/version, time bounds, and correlation/idempotency context.
- Mandatory atomicity: Ledger validates and consumes the proof in the same transaction that creates Task/Lease/Outbox state; any failed check must leave no partial mutation.
- Still unresolved: independent signer custody and lifecycle; OpenClaw executor tenancy; required observation coverage. No implementation is authorized by this decision alone.
- Required hostile cases include forged Scheduler origin, cross-tenant/task substitution, key compromise/revocation, expiry, policy drift, replay, conflicting idempotency, concurrent duplicate admission, crash/revocation races, stale Lease generation, and signer outage.
- This is a documentation-only owner-decision record on the isolated integration branch. No source code, other repository, main branch, Cloudflare resource, migration, or deployment was changed.


## Hostile implementation finding — Task Admission issuer gap

- Reviewed PR #557 at exact head `b32a6f4a0385a75dc323265b1957dd6fb82b4559`.
- Reviewed `admission-signer/worker.js` blob `885414c51c9d99f87acb921489213fd68003256a`; it implements tenant execution-key provisioning and TenantDirectory-asserted execution-start signing, not the Platform-global Task Admission grant issuance API.
- Reviewed `identity/tenant-directory.js` blob `1f4f4ed3b8c646c4d149d7a2aba6ec8bb9e52bf4`; the inspected implementation uses the signer for execution-start permits. No call to `createTaskAdmissionGrant` was found in that source.
- Reviewed `orchestrator-ledger.js` blob `537122bb12ab120d66810e469ff8319ea6ed23fe`; Ledger verifies Task Admission grants against `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS`.
- Reviewed `cloudflare-test/orchestrator-ledger-admission.test.js` blob `91f62b1aeab0896d0d3256c71fe6185a59c53bcf`; test fixtures generate an Ed25519 keypair and call `createTaskAdmissionGrant` directly. This is verifier/test evidence, not proof of a production issuance path.
- PR #557 exact-head workflows: Cloud Engineering Connector CI run `47102891169` SUCCESS; Full History Secret Scan run `47102891035` SUCCESS. No submitted review or inline review thread was returned.
- PR #557 vs #426 compare: DIVERGED, 265 ahead / 76 behind, merge base `919b19ca3d3887352cdef06b03c668ead04fbce7`; extensive overlap remains. Neither candidate is selected.
- Conclusion: the execution-start Admission Signer in #557 must not be represented as the Platform-global Task Admission signer. Production Task Admission grant issuance remains NOT ESTABLISHED / BLOCKED.
- Recommended trust flow recorded in the plan: TenantDirectory policy receipt + authenticated Platform-global Scheduler workload identity + isolated Platform Admission Signer + atomic Ledger consumption.
- Signer custody is still awaiting explicit owner approval. No runtime source, main branch, other repository, Cloudflare resource, migration, or deployment was changed in this audit.


## Cross-repository candidate refresh — 2026-12-05

The plan now includes the full current candidate matrix and exact-head evidence IDs. Key findings:
- Backend PR #2 head `fa99a5e662d8c6d903296af4ee670beb4131df6a`: Runtime CI and Quality Gate pass; Root CI and org-policy PR runs fail closed at release governance. PR #19 head `5befeb7d08cc9c268e8025b8ff49d2c649268453` is stacked on #2 and its current exact-head Runtime/CI/Quality/org-policy runs are green. Neither proves Multi-Tenant authorization or task/lease lifecycle.
- Hub PR #54 head `7ec71e1538de83d657a9ef645892ec45c33a55f2` passes exact pinned Backend integration runs `47404370507` and `47404379794`, plus Hub CI `47404379765`. This proves only the tested BrainClient contract against Backend #19.
- Hub PR #55 head `82d6c64aeccdf892e1d52b852bfdacf22c027f75` has CI `47398170971` and integration `47398171036` green; it documents, but does not fix, semantic search mismatch (Backend returns HTTP 501).
- OpenClaw PR #4 head `6a27c358fd6ccffdaa274b0760eb99085835b588` and PR #5 head `7043062c4542f13678d69e2a11ebf3d9bc5343a7` returned no exact-head push/PR workflow runs or combined status. Both remain unverified.
- Chat-gpt PR #557/#426 remain divergent with 11 shared implementation paths; #557 exact-head Connector CI and Full History Secret Scan are green but there are no submitted reviews or inline review threads. The source inspection further establishes that #557's isolated Admission Signer signs tenant-scoped execution-start permits, not Platform-global Task Admission grants.
- No exact immutable SHA set across all repositories has passed the complete producer/consumer, identity, admission, revocation, and executor acceptance suite. Overall integration remains INCOMPLETE / NOT RELEASE-READY.
