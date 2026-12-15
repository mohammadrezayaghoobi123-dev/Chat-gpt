# Reviewer Workflow and Cross-Repository Evidence Refresh — 2026-12-04

> **Historical evidence notice — 2026-12-06:** This document records an earlier repository and architecture snapshot. External agent-runtime references, including any OpenClaw executor scope or acceptance criteria, are historical provenance only and are superseded by the owner decision excluding external runtimes. They are not current components, dependencies, blockers, or authorization. The current bounded executor boundary is the tenant-scoped Executor Gateway inside Chat-gpt. Do not use this snapshot as current-state evidence without exact-head revalidation.


## Scope and evidence discipline

This is a read-only evidence refresh for Dashboard PR #561. It does not activate a service, approve a draft contract, configure credentials, or grant merge/deployment authority. Exact source refs, workflow outcomes, and runtime state are separate evidence classes.

## Chat-gpt Reviewer workflow candidate stack

| PR | Candidate head | Scope | Exact-head verification | State |
|---|---|---|---|---|
| #572 | `04c191731ccc414ba913bb5759c0dfb051e02858` | Immutable Acceptance Contract reapplication on the current review parent | CI `47387996382` SUCCESS (220 Node / 314 Vitest); Full History Secret Scan `47387996472` SUCCESS (6,509 commits, no leaks) | OPEN / DRAFT / UNMERGED |
| #573 | `521c09a6209f0ca7dc3298e23ad88eeae1ee7bd0` | Purpose-bound signed completion-evidence binding to Ledger submission | CI `47389295163` SUCCESS (220 Node / 316 Vitest); Full History Secret Scan `47389295522` SUCCESS (6,522 commits, no leaks) | OPEN / DRAFT / UNMERGED |
| #577 | `a6aa8ae3a923ea64bfea5ad3e1c7cc4d25208d17` | TenantDirectory schema v10; immutable 30-second Reviewer authorization reservation; active membership and project-policy snapshot; append-only audit | Cloud Engineering Connector CI `47393294059` SUCCESS; Full History Secret Scan `47393294142` SUCCESS | OPEN / DRAFT / UNMERGED |
| #579 | `4f057d0274c15d90cec13b654d63b4654aebe0a3` | Ledger preflights and consumes the reservation atomically; canonical `COMPLETION_EVIDENCE_TRUSTED_ISSUERS` binding and two no-mutation tests for missing evidence trust configuration | CI `47402578645` SUCCESS (220 Node / 320 Vitest); Full History Secret Scan `47402578920` SUCCESS | OPEN / DRAFT / UNMERGED |
| #582 | `2a20332b73f9b46d10405c145ab62ea9e74779ad` | Rebased authenticated MCP claim/submit tools; tenant-scoped Ledger routing convention `tenant:<tenant_id>`; 32 KiB report cap | CI `47403015398` SUCCESS (224 Node / 320 Vitest); Full History Secret Scan `47403015488` SUCCESS | OPEN / DRAFT / UNMERGED |

### Security semantics and limits

- TenantDirectory reservation creation is the authorization linearization point. A membership/policy revocation committed before reservation creation denies the request.
- A revocation after reservation issuance does not retroactively revoke the 30-second capability. Immediate cross-Durable-Object revocation is not claimed.
- Reservation and audit records are append-only; retention/compaction is not yet implemented and storage growth must be addressed before high-volume production use.
- Reviewer evidence verification checks the purpose-bound signature and the signed digest binding. It does not fetch source bytes, independently recompute the source digest, establish evidence completeness/executability, or prove that acceptance criteria are true.
- Key custody, onboarding, rotation, revocation, tenant policy provisioning, external Reviewer service, and live runtime bindings remain unconfigured/unverified.
- PR #582's Worker tools are not in the unauthenticated public read-only allowlist. The MCP bearer authenticates a service caller; it does not itself establish a human Reviewer identity.
- No Dashboard, Backend, MCP Hub, or OpenClaw live adapter is connected to this candidate workflow. Dashboard remains read-only.

## Backend and MCP Hub

- Backend PR #2 current head: `fa99a5e662d8c6d903296af4ee670beb4131df6a`; base main `489d086d38f46165084c7c6b5bf918be83f9fa0a`; 83 ahead / 0 behind.
- Backend Runtime Build and Contract CI `47393252644`, Quality Gate `47393252344`, and PR Quality Checks `47393252322` passed. Root CI `47393252570` and Organization Policy `47393252340` failed closed because the Production checklist is 0 complete / 120 open. Do not mark unsupported items complete to bypass the gate.
- MCP Hub PR #54 current head: `912a33471f044bc565e1b0d52d1dd687c2a2b611`. Its integration workflow pins Backend PR #19 exact head `6efbaa38860835cb1294ba4c52fe3e499b63932e`, stacked on PR #2 head `fa99a5e...`. Hub CI `47398503484` and integration `47398503280` passed for the tested BrainClient/PostgreSQL 16 contract only; this does not prove tenant isolation, semantic retrieval, Task Admission, Reviewer workflow, or Production readiness.
- MCP Hub PR #55 current head: `82d6c64aeccdf892e1d52b852bfdacf22c027f75`; documentation-only hostile review. Semantic search remains `SEMANTIC_SEARCH_UNAVAILABLE` (HTTP 501) in the Backend contract; hybrid is tested, semantic is not established. The Hub API contract explicitly constrains client endpoints; no new API was added without owner approval.

## Dashboard verification and release state

- Dashboard PR #561 exact verified head: `f0ebe4a495347c9ad9248f23a84e9e8e6eadc40f`; Dashboard CI `47404351192` passed 24/24 tests (0 failed, 0 skipped).
- Full History Secret Scan `47398819894` passed: 6,598 commits scanned, no leaks found; merge-resolution scan covered 191 merges (190 eligible, zero unsupported, zero unscanned).
- Allowlist-necessity proof remains `UNKNOWN / NOT RUN`; a passing full-history baseline does not prove every historical allowlist exception is necessary.
- The Dashboard is static and read-only. It does not invoke Ledger methods, claim Leases, submit reviews, configure secrets, or deploy.
- Production authorization remains **NONE**. Source code and green CI do not prove live Cloudflare bindings, Staging acceptance, or Production authority.

## OpenClaw boundary

The inspected OpenClaw fork has no verified Master_Brain Task/Lease adapter. The bundled `gbrain` extension targets a separate project; generic model-task and remote-access tools do not establish tenant identity, Task Admission, lease-generation fencing, or an authorized executor binding.

## Required next proofs

1. Reconcile the full PR dependency stack in order; keep all candidate PRs Draft until exact-head CI, Secret Scan, ancestry, and hostile tests pass.
2. Establish independent key governance and tenant policy provisioning without copying shared service credentials into human identity.
3. Add source-byte retrieval and digest recomputation plus evidence completeness/executability checks before making factual acceptance claims.
4. Define reservation retention/compaction and recovery behavior.
5. Establish actual Staging bindings and test claim/submit, revocation races, replay, expiry, stale generation, and rollback without touching Production.
6. Obtain explicit owner approval before changing the MCP Hub API contract or connecting the Dashboard/OpenClaw to write-capable services.


## Dashboard exact-head verification addendum

- Dashboard PR #561 head `d3ae405041e5bccc6526318496b90b2826e8626f` passed CI run `47400668530` (24/24 tests, 0 failures, 0 skipped).
- Full History Secret Scan `47400668685` passed: Gitleaks 6,604 commits, no leaks; merge-resolution coverage 191 covered / 190 eligible / 0 unsupported / 0 unscanned.
- Allowlist-necessity proof remains UNKNOWN / NOT RUN. Dashboard remains read-only, OPEN/DRAFT, and not a live runtime acceptance proof.


## Backend PR #19 and current MCP Hub integration refresh

- Backend PR #19 exact head `6efbaa38860835cb1294ba4c52fe3e499b63932e`, stacked on PR #2 exact head `fa99a5e662d8c6d903296af4ee670beb4131df6a`. Runtime Build and Contract CI `47397870070` passed 45/45 tests; Root CI `47397881537` passed; Quality Gate `47397881639` and Organization Policy `47397881526` passed. PR #19 adds auth/rate-limit rejection audit events only; it does not remove PR #2's Production checklist blocker (0/120).
- MCP Hub PR #54 exact head `912a33471f044bc565e1b0d52d1dd687c2a2b611` pins Backend PR #19 exact head `6efbaa38860835cb1294ba4c52fe3e499b63932e`. Integration `47398503280` and Hub CI `47398503484` passed. This proves only the tested BrainClient/PostgreSQL 16 integration contract.
- Hub PR #55 exact head `82d6c64aeccdf892e1d52b852bfdacf22c027f75` remains open/draft and documents the semantic-search 501 mismatch; no contract resolution has been approved.


## Hostile reconciliation — membership revocation branch conflict

PR #575 and PR #578 form a separate revocation-fence branch family from the Reviewer reservation path:

- PR #575 current head `5525cd44979b67fc42a3a74575f8a8181c4cd954` implements the Ledger-side signed membership fence; Cloud Engineering Connector CI `47416102884` and Full History Secret Scan `47416102896` pass. TenantDirectory finalization and authenticated receipt verification remain absent.
- PR #578 current head `241be44d34dd8cb503e35a680ab0983f60719500` is no longer test-only: it persists TenantDirectory revocation intent, suspends membership, emits a signed transition, and includes the Ledger fence/receipt path. It is diverged from the current PR #575 parent by 24 ahead / 20 behind with eight overlapping files; no exact-head PR or push workflow runs are recorded. It still lacks TenantDirectory finalization and independent Ledger-receipt verification. Results for older SHAs do not establish this HEAD.
- PR #577/#579 use a distinct 30-second reservation model. PR #579 has no `applyMembershipRevocationFence` method or `orchestrator_membership_authorization_fences` table. Its semantics explicitly allow a valid reservation to survive later revocation until expiry.
- Compare results show these branches diverge from common base `6be14d4210c0d4fc18a0b987b4ce4b259c813008`; do not merge/cherry-pick as a linear sequence. Owner decision required: bounded 30-second capability vs complete two-phase revocation fence.

## Corrected Reviewer stack and stale PR replacement

- PR #579 head `4f057d0274c15d90cec13b654d63b4654aebe0a3` fixes the evidence issuer variable to `COMPLETION_EVIDENCE_TRUSTED_ISSUERS`, and adds no-mutation tests for absent evidence keys and issuer policy. CI `47402578645`: Node 220/220, Vitest 320/320 in 37 files, npm audit 0 vulnerabilities. Full History Secret Scan `47402578920`: 6,614 commits, no leaks; merge-resolution 191/190/0/0. Allowlist necessity remains UNKNOWN / NOT RUN.
- PR #580 was closed, unmerged, because its head was based on the previous #579 head. Rebased successor PR #582 head `2a20332b73f9b46d10405c145ab62ea9e74779ad` is based on corrected #579 head `4f057d...` and changes only Worker, worker tests, and MCP README. CI `47403015398`: Node 224/224, Vitest 320/320 in 37 files, npm audit 0 vulnerabilities; Full History Secret Scan `47403015488` remains in progress at this addendum.
- PR #582 remains Draft; no deployment, Staging mutation, Production operation, key provisioning, Dashboard adapter, Hub API change, or OpenClaw executor connection.


## Rebased MCP Worker verification

- PR #582 exact head `2a20332b73f9b46d10405c145ab62ea9e74779ad`, based on corrected PR #579 head `4f057d0274c15d90cec13b654d63b4654aebe0a3`.
- Cloud Engineering Connector CI `47403015398`: PASS, Node 224/224, Vitest 320/320 across 37 files, npm audit 0 vulnerabilities, syntax and Wrangler dry-run checks passed.
- Full History Secret Scan `47403015488`: PASS, Gitleaks 6,617 commits, no leaks; merge-resolution 191 covered / 190 eligible / 0 unsupported / 0 unscanned. Allowlist necessity remains UNKNOWN / NOT RUN.
- PR #580 is closed unmerged as stale-base; PR #582 is the rebased successor. Both remain Draft/unmerged; no deployment.


## Stale MCP branch disposition

PR #580 (`d473bec41e32dad24c18182de6a909c0aabed167`) was closed unmerged because it remained based on the previous #579 head. Its rebased successor is PR #582 (`2a20332b73f9b46d10405c145ab62ea9e74779ad`) based on corrected #579 head `4f057d0274c15d90cec13b654d63b4654aebe0a3`; exact CI and Full History Secret Scan both pass. No merge or deployment.


## Dashboard exact-head verification — final candidate snapshot

- Dashboard PR #561 exact head `f0ebe4a495347c9ad9248f23a84e9e8e6eadc40f` is OPEN/DRAFT, 88 commits ahead / 0 behind main; mergeable=true is only a conflict-status indicator, not approval.
- Dashboard CI `47404351192`: PASS, 24/24 tests, 0 failures, 0 skipped.
- Full History Secret Scan `47404351130`: PASS, 6,628 commits scanned, no leaks; merge-resolution coverage 191 covered / 190 eligible / 0 unsupported / 0 unscanned.
- Allowlist necessity remains UNKNOWN / NOT RUN because the independent full-coordinate oracle and reviewed 16-scan legacy matrix are not implemented. No allowlist necessity PASS is claimed.
- Dashboard remains read-only. No live Cloudflare binding parity, Staging acceptance, Production authorization, or OpenClaw execution integration is established.


## Active Reviewer workflow dependency lineage

The current base refs form a linear candidate stack: **#572 → #573 → #577 → #579 → #582**.

- #572 exact head `04c191731ccc414ba913bb5759c0dfb051e02858`; CI `47387996382` passes 220 Node / 314 Vitest; Full History Secret Scan `47387996472` passes (6,509 commits, no leaks).
- #573 exact head `521c09a6209f0ca7dc3298e23ad88eeae1ee7bd0`; CI `47389295163` passes 220 Node / 316 Vitest; Full History Secret Scan `47389295522` passes (6,522 commits, no leaks).
- #577 exact head `a6aa8ae3a923ea64bfea5ad3e1c7cc4d25208d17`; CI `47393294059` passes 220 Node / 317 Vitest; Full History Secret Scan `47393294142` passes (6,569 commits, no leaks).
- #579 exact head `4f057d0274c15d90cec13b654d63b4654aebe0a3`; CI `47402578645` passes 220 Node / 320 Vitest; Full History Secret Scan `47402578920` passes (6,614 commits, no leaks).
- #582 exact head `2a20332b73f9b46d10405c145ab62ea9e74779ad`; CI `47403015398` passes 224 Node / 320 Vitest; Full History Secret Scan `47403015488` passes (6,617 commits, no leaks).

All five are OPEN/DRAFT/UNMERGED. PR #576 is an alternative acceptance/evidence branch; PR #575/#578 are a separate membership-revocation design. Do not merge or cherry-pick those alternatives into the active stack without file-level reconciliation.


## Owner decision: bounded reservation plus independent immediate revocation — 2026-12-04

The system owner approved both controls as complementary:

- **Normal Reviewer authorization:** immutable TenantDirectory reservation with a maximum 30-second lifetime, as implemented in candidate PRs #577/#579. A revocation after reservation issuance does not retroactively cancel that capability; the bounded validity is explicit contract semantics.
- **Immediate membership revocation:** separate two-phase protocol, candidate PRs #575/#578. Phase 1 suspends membership, disables policy grants, advances the authorization epoch, and persists REVOCATION_PENDING. Phase 2 commits the signed Ledger fence, invalidates affected Reviewer Leases, and only then finalizes the TenantDirectory intent after authenticated receipt verification.

Hostile boundary review:
- PR #575 current HEAD `5525cd44979b67fc42a3a74575f8a8181c4cd954` contains Ledger fence/receipt persistence and `applyMembershipRevocationFence`; exact-head CI `47416102884` and Full History Secret Scan `47416102896` pass.
- PR #578 current HEAD `241be44d34dd8cb503e35a680ab0983f60719500` contains TenantDirectory intent creation/suspension and signed transition assertion emission, plus the Ledger fence/receipt path. It has no TenantDirectory finalization method and no independent Ledger receipt authentication.
- The current #578 head is 24 commits ahead / 20 behind the current #575 parent and overlaps eight files. No exact-head PR-event or push workflow run is recorded. The prior CI result `47409607011` and Full History Secret Scan `47409607017` were for older head `f9bb9bb0310296833f890f9fb23008cef5359074`; they do not validate `241be44d34dd8cb503e35a680ab0983f60719500`.
- A green secret scan on an older SHA does not offset missing protocol stages or absent exact-head CI.

Decision consequence: retain #577/#579 reservation chain unchanged; continue #575/#578 as a separate branch family. No merge, deploy, Staging mutation, Production authorization, or live key provisioning. REVOCATION_PENDING must remain fail-closed through any uncertain cross-DO outcome. Finalization requires a Ledger receipt authenticity mechanism, not merely caller-supplied receipt fields.
