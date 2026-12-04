# Atomic Integration v2 — Hostile PR Topology and Contract Audit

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
3. OpenClaw executor model: tenant-scoped first-class executor or separately approved single-tenant local executor?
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
