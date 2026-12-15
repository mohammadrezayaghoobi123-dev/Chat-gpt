# Registry Terminalization — Atomic Implementation Plan

**Date:** 2026-12-14  
**Status:** Execution plan; runtime work is gated by Phase 0 and Phase 1 evidence.  
**Architecture:** User-approved B+C (Independent Evidence Verification + policy-bound Evidence Quorum).  
**Parent chain:** PR #683 (Task Admission linkage) and PR #693 (architecture/specification).  
**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`.

## Goal

Complete Registry-bound Task terminalization without allowing Task state, an Executor assertion, a timeout, an expired lease, or a single uncorroborated reviewer statement to prove the external effect. Preserve immutable admission roots, append-only events, and receipts. Release only the exact active Scope Lock after a verified Resolution Receipt/Event commits in the same TenantRegistry transaction.

The system provides local atomicity, durable receipts, at-least-once delivery, deduplicated replay, and reconciliation. It does not claim cross-service ACID or absolute exactly-once execution.

## Non-negotiable constraints

- Work only on a feature branch stacked on PR #693. Do not change Main or Production.
- No merge, deployment, or staging smoke without separate explicit authorization.
- Do not read, print, copy, or modify secret values.
- No new stateful service/database unless an existing deployment is proven unable to satisfy the required isolation and a separate architecture decision is recorded.
- Scheduler cannot select, weaken, or override risk tier, evidence policy, trust-domain count, or effect-disposition rules.
- Never count two assertions as independent merely because they have different KIDs or issuer strings. Independence requires separate trust domains, collection paths, and upstream provenance.
- Any valid contradictory evidence yields DISPUTED; missing evidence yields UNKNOWN; quorum cannot erase contradiction.
- Lease expiry alone never proves quiescence or releases a Registry lock.
- No mutation/deletion of immutable operation roots, append-only events, or receipts.
- Delete only the exact active Scope Lock row after the Resolution Event and immutable Resolution Receipt are inserted and verified in the same local Registry transaction. A missing lock without a matching valid receipt is an integrity failure.
- Do not weaken the current release trigger to allow arbitrary terminal states. Extend it only alongside verifiable signed terminal/ACK/resolution contracts.

## Phase 0 — Freeze baseline and clear parent quality gate

**Read-only / no runtime edits.**

1. Record exact heads and base relationships for PRs #646, #648, #649, #683, and #693.
2. Re-run CI and Full History Secret Scan for the exact parent PR #683 head; do not reuse predecessor-SHA results.
3. Resolve the SonarQube new-code duplication failure on PR #683 (6.1% against a 3% limit) using Sonar's exact duplicated-block locations. Do not guess which blocks Sonar counted. If Sonar does not expose the duplicated-block details, record the gate as unresolved and keep the chain Draft.
4. Re-run CI and Full History Secret Scan on the exact PR #693 head after every documentation change.
5. Confirm no PR in the stack was merged or deployed.

**Exit criteria:** exact-SHA CI/secret-scan evidence exists; Sonar duplication is below threshold or the user explicitly accepts the residual quality gate; all stack base/head relationships are recorded.

## Phase 1 — Evidence provenance inventory (blocking)

Create a machine-reviewable source inventory before implementing a quorum.

For every candidate source record:
- stable source kind and source ID;
- issuing authority and issuer identifier;
- KID ownership, purpose, rotation/revocation and verify-only policy;
- independently deployed process/service identity;
- evidence collection path and upstream lineage;
- data observed (execution intent, execution result, external effect, review, reconciliation, etc.);
- scope fields available (tenant/project/task/admission/operation/attempt/claim generation/lease generation);
- freshness and clock-skew bounds;
- replay/revocation behavior;
- whether the source can mutate Task, Directory, or Registry state.

**Current repository-grounded inventory:**

| Candidate | Existing contract | Limitation | Quorum status |
|---|---|---|---|
| Completion Reviewer | `orchestrator-reviewer-identity.js`; issuer `master-brain-reviewer`; purpose `completion-review`; Ed25519 key registry; review report/evidence digest and outcome | Specific to completion review; not a general terminal attestation; separate deployment/collection path and independent upstream evidence are not proven | Not yet countable |
| Reconciliation Evidence | `orchestrator-reconciliation-evidence.js`; issuer allowlist and Ed25519 keyset | Purpose is only `reconcileExpiredLease`; proves a constrained reconciliation assertion, not task outcome or external effect | Not countable for terminal outcome |
| Executor/worker assertions | Existing Ledger worker assertion path | Same execution authority/path; not independent evidence of its own effect | Not countable |
| Ledger Task/Outbox state | Task state and durable Ledger records | Same service's state record; not an independent witness to external effect | Corroborating lifecycle record only |
| TenantDirectory/Registry events and receipts | Authoritative admission/claim/reservation and future ACK/Resolution records | Prove control-plane transitions, not independently observed external execution effect | Corroborating control-plane evidence only |
| Artifact Service / External Witness | No implementation or contract found in inspected repository tree | Existence, deployment, provenance, and keys unverified | UNKNOWN; do not assume available |

**Exit criteria:** at least the policy-required number of genuinely independent, provenance-verified trust domains is identified for each risk tier and outcome type. If unavailable, terminal evidence decision remains UNKNOWN and the Scope Lock stays held. Do not invent test-only production sources.

## Phase 2 — Authoritative Evidence Policy in TenantDirectory

**Owner:** TenantDirectory policy authority.  
**Do not place policy selection in Scheduler or Executor.**

1. Inspect the full TenantDirectory policy-rule schema, policy write path, migration version, audit event format, and Directory Signer policy receipt contract.
2. Define a versioned, immutable Evidence Policy object with:
   - `evidencePolicyId`, `evidencePolicyVersion`, canonical `evidencePolicyDigest`;
   - `riskTier` (R0/R1/R2);
   - required evidence source kinds;
   - minimum distinct trust domains and minimum supporting sources;
   - maximum evidence age and maximum clock skew;
   - contradiction handling;
   - allowed Task outcome/effect-disposition pairs.
3. Bind the policy to the exact TenantDirectory policy decision and resource scope. Missing, malformed, stale, or ambiguous policy must fail closed.
4. Add authenticated policy administration, immutable version history, monotonic policy epoch/version, and audit events. Do not add implicit defaults that silently downgrade a missing policy.
5. Extend `authorizeProjectAction` and the Directory Signer receipt to return/sign the exact policy snapshot.
6. Bind the same immutable snapshot into Platform Admission Grant claims, Ledger Task Admission Receipt, and `task.admitted` event. Preserve the exact base-vs-Registry proof schemas and reject omission/substitution on replay.
7. Add tests for policy default-deny, stale version, resource mismatch, downgrade, policy mutation after admission, canonical digest mismatch, and cross-tenant substitution.

**Exit criteria:** an admitted Task carries a cryptographically bound, immutable Evidence Policy snapshot issued by TenantDirectory; Scheduler cannot change it.

## Phase 3 — Independent, read-only Terminal Evidence Verifier

1. Prove whether an existing independently deployed Worker can host the verifier. The Platform Admission Signer is only a candidate; its current signing authority and deployment boundary must be assessed before reuse.
2. Verifier must have no Task, TenantDirectory, or TenantRegistry mutation authority. It must not hold admission-grant signing keys or Ledger terminal-receipt signing keys.
3. Define a dedicated issuer, audience, purpose, Ed25519 key registry, canonical serialization, KID rotation/verify-only/revocation semantics, maximum token size/lifetime, and clock-skew rules.
4. Verify every evidence item's signature, issuer, source kind, trust domain, scope, age, lineage digest, and immutable payload digest.
5. Deduplicate by source identity and trust domain; do not let multiple KIDs for one source inflate quorum.
6. Apply contradiction before quorum:
   - any valid conflict → `DISPUTED`;
   - insufficient or unavailable evidence → `UNKNOWN`;
   - threshold met without conflict → `SUPPORTED` or `REJECTED` under policy;
   - never turn UNKNOWN into pass/fail.
7. Emit a signed Terminal Attestation bound to tenant/project/task/admission/operation, attempt number, claim generation, lease generation, reservation, Registry linkage digest, evidence bundle digest, policy snapshot, decision, Task outcome, effect disposition, trust-domain set/count, and expiry.
8. Test forged/expired/revoked signatures, duplicate domains, same-lineage sources, conflicting evidence, stale bundles, scope substitution, policy substitution, and verifier outage.

**Exit criteria:** independent deployment and read-only authority are demonstrated; real source contracts satisfy policy; verifier output is signed and scope-bound.

## Phase 4 — Ledger Terminal Receipt (local atomic boundary A)

**Candidate files:** `orchestrator-ledger.js`, a dedicated terminal-attestation verification module, Ledger migration, focused Cloudflare Durable Object tests.

1. Add a new monotonic Ledger migration for immutable terminal receipt storage, unique identity constraints, append-only triggers, and required indexes. Migration version must be read from the current branch before choosing the next number.
2. Define receipt identity and idempotency scope using task/admission/operation/attempt/claim generation/lease generation and exact attestation digest.
3. Verify Terminal Attestation using the dedicated verifier public-key configuration and immutable admission-time Evidence Policy.
4. Gate every terminal transition path, not only `COMPLETED`. No alternate API, recovery path, test-only route, or internal helper may bypass verification.
5. In one Ledger transaction: validate exact fence/current Task version; persist immutable Terminal Receipt; append terminal event; enqueue Directory outbox for Registry-bound operations; transition Task; invalidate execution lease.
6. Exact replay returns the same receipt. Changed digest, outcome, scope, or generation returns conflict/hold. Unknown/disputed/missing attestation cannot terminalize.
7. Keep Task outcome separate from effect disposition:
   - `COMPLETED + COMMITTED + SUPPORTED` may proceed;
   - `FAILED/CANCELLED + NO_EFFECT + SUPPORTED` may proceed only if policy allows;
   - `PARTIAL` requires policy-approved compensation/closure proof;
   - `UNKNOWN/DISPUTED` remains held;
   - `REJECTED` cannot be treated as successful terminalization.
8. TDD: add failing tests first for every terminal path, then implement, then run focused suite and schema/readiness regressions.

**Exit criteria:** no terminal state is reachable without a valid immutable signed Terminal Receipt; receipt/event/outbox/task/lease updates are one atomic Ledger transaction.

## Phase 5 — TenantDirectory Terminal ACK (local atomic boundary B)

**Candidate files:** `identity/tenant-directory.js`, `identity/tenant-directory-adapter.js`, Directory Signer worker, Directory migration, focused tests.

1. Add a durable inbox/dedup record keyed by exact Ledger receipt identity/digest and Registry admission linkage.
2. Verify Ledger Terminal Receipt and attached Terminal Attestation against the accepted Registry root, environment, operation, outbox, attempt, Task Admission, claim/lease generations, linkage digest, and Evidence Policy.
3. Reject stale, revoked, contradictory, unknown, partial-effect, or scope-mismatched evidence.
4. In one Directory transaction: persist inbox result, append immutable terminal event, persist signed Directory ACK, and enqueue Registry outbox.
5. Exact duplicate delivery returns the exact prior ACK; changed digest/scope conflicts and holds.
6. No network call inside the local transaction.

**Exit criteria:** a signed, immutable Directory ACK is durably bound to the exact Ledger Terminal Receipt and Registry operation.

## Phase 6 — TenantRegistry Resolution and guarded Scope Lock release (local atomic boundary C)

**Candidate files:** `tenant-registry.js`, Registry schema/migration, `cloudflare-test/tenant-registry-permit-admission.test.js`.

1. Replace the current hard-coded `COMPLETED` / `ledger_task_completed` resolution predicate only after signed Ledger Terminal Receipt and Directory ACK contracts are available.
2. Verify both signatures and all shared scope fields against the immutable admission root and exact active Scope Lock owner.
3. Validate policy-approved Task outcome/effect disposition. Unknown, disputed, partial effect, stale generation, invalid signature, or missing evidence keeps the lock.
4. In one local Registry transaction:
   - re-read root and exact lock owner;
   - verify no prior conflicting resolution;
   - append the immutable Resolution Event;
   - insert immutable Resolution Receipt;
   - delete only the exact active Scope Lock row through the guarded path;
   - verify the exact row is absent;
   - commit.
5. Any error or failed postcondition aborts the transaction. Root, events, and receipts remain immutable.
6. Replay returns the original Resolution Receipt. Missing lock without a matching valid receipt is integrity corruption.
7. TDD failure cases: receipt insert failure; event sequence conflict; delete trigger rejection; wrong lock owner; concurrent resolution; duplicate delivery; crash before commit; replay after commit; root tamper; wrong environment; outcome/effect mismatch.

**Exit criteria:** the only path that removes an active Scope Lock is the same local transaction that persists a valid immutable Resolution Event/Receipt.

## Phase 7 — Ledger final confirmation (local atomic boundary D)

1. Verify the signed Registry Resolution Receipt against the original admission root and Ledger terminal receipt.
2. Persist immutable Registry-resolution confirmation and append Ledger event in one local transaction.
3. Exact replay is idempotent; changed digest, missing root, or wrong generation is a hold/integrity failure.
4. Registry remains unresolved until its own Resolution Receipt is valid; Ledger Task terminal state alone is not Registry resolution.

**Exit criteria:** all four services have durable, independently verifiable evidence for their local transition.

## Phase 8 — Adversarial integration and release evidence

Run focused and full tests, migration replay/rollback safety checks, typecheck, build, npm audit, secret scan, static analysis, and CI on exact SHA. Test cross-service crash points and at-least-once duplicate delivery. Record run IDs and exact commit SHA.

Required scenarios include:
- crash before/after each local commit and lost response;
- duplicate and reordered outbox deliveries;
- stale attempt/claim/lease generations;
- old/revoked/verify-only keys and clock skew;
- policy update after admission;
- one source presenting multiple KIDs;
- same upstream lineage masquerading as independent domains;
- contradictory signed evidence despite quorum;
- UNKNOWN/DISPUTED/partial effect;
- failed Scope Lock delete and missing lock without receipt;
- exact replay after Durable Object eviction.

**Final gate:** independent hostile review, all quality gates pass or explicitly accepted, all exact-SHA evidence recorded, and explicit user authorization for any merge/deploy. No production activation merely because tests pass.

## Historical verification record (2026-12-14; not current-head evidence)

- The last fully observed PR #693 verification snapshot was head `0915cf36e80b38ebcf3c8a94c1617fb034d53282`.
- Full History Secret Scan run [49256246189](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49256246189) succeeded on that exact SHA only.
- SonarQube Quality Gate passed on that exact PR #693 snapshot: 0 new issues, 0 accepted issues, 0 new dependency risks, 0 security hotspots, and 0.0% duplication on new code. This is documentation-only quality evidence, not runtime test coverage.
- These results do **not** apply to any later commit on the PR #693 branch. The current branch head and its scan status must be read from PR metadata and exact-SHA workflow runs; a documentation update itself creates a new head requiring a new scan.
- Parent PR #683 exact head `69021f3644aa2b1a2b8d60ab0bbc871c90904046`: Cloud Engineering Connector CI run [49241525948](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49241525948) and Full History Secret Scan run [49241526165](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49241526165) both completed with **success** on that exact SHA.
- Parent PR #683 SonarQube Quality Gate remains **failed**: 6.1% new-code duplication against a maximum of 3%. The accessible Sonar bot comment reports the aggregate metric but not the duplicated-block locations. No speculative refactor has been made.
- No deployment, staging smoke, Main/Production mutation, or secret read.

## 16. Live repository verification observation (2026-12-14)

Read-only GitHub connector observation performed after reconnecting the repository integration:

- PR #693 was open, Draft, and unmerged. Its observed head at the time of this check was `7abd9d06f3c89588f180d4fd7117bc4847b62183`; its base was `feature/scheduler-directory-signer-linkage-20261213` at `69021f3644aa2b1a2b8d60ab0bbc871c90904046`.
- The changed-file inventory contained exactly the three documentation files listed in this plan/spec/audit. No runtime source, migration, Worker binding, or secret file was changed in PR #693.
- Full History Secret Scan run [49270943593](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49270943593) completed successfully when queried for the exact observed PR #693 head above. Its only job, `Gitleaks PR diff and all fetched refs`, completed successfully.
- No other pull_request workflow run and no combined commit status were returned for that observed PR #693 head. Therefore Typecheck, tests, Build, npm audit, and SonarQube status are **not established** for it by this observation.
- PR #683 remains open, Draft, and unmerged at `69021f3644aa2b1a2b8d60ab0bbc871c90904046`. Its recorded Cloud Engineering Connector CI run [49241525948](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49241525948) and Full History Secret Scan run [49241526165](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49241526165) succeeded on that exact head. Its SonarQube duplication gate remains failed at 6.1% against the 3% limit; exact duplicated-block locations remain unavailable.
- This is a point-in-time observation, not a verification claim for any subsequent commit. Any new commit to PR #693 requires fresh exact-head checks. No merge, deployment, staging smoke, Main/Production mutation, or secret read was performed.

## 17. Exact-head scan completion update (2026-12-14)

This section supersedes only the in-progress scan status stated in Section 16; it does not change the recorded source inventory or establish broader CI.

- Current PR #693 head rechecked: `e3cd2bdfd154ab4b7bf8441e4ab5c6fae4ec61a0`; base remains `69021f3644aa2b1a2b8d60ab0bbc871c90904046`.
- Full History Secret Scan run [49292564988](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49292564988) completed with **success** on that exact head. The job `Gitleaks PR diff and all fetched refs` completed successfully, including PR change-range scan, merge-resolution diff scan, fetched refs/reachable history scan, and post-checkout step.
- No other `pull_request` workflow run and no combined commit status were returned for this exact head. Typecheck, tests, Build, npm audit and SonarQube therefore remain **UNKNOWN / not evidenced** for this SHA.
- PR #693 remains Draft/open/unmerged and documentation-only. No runtime source, migration, Worker binding, secret, Main/Production resource, or deployment was changed.
- This update does not supersede PR #683's independent SonarQube blocker: 6.1% new-code duplication versus the 3% threshold, with exact duplicated-block locations still unavailable.

## 18. Follow-up exact-head scan completion (2026-12-14)

- PR #693 exact head `198de351c8a0bdc52c49812be60b63d06e7bb832` was rechecked after Section 17.
- Full History Secret Scan run [49293290536](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/49293290536) completed with **success** on that exact head.
- The result is limited to the full-history secret scan. No other `pull_request` workflow run and no combined status were returned for that SHA; Typecheck, tests, Build, npm audit and SonarQube remain UNKNOWN / not evidenced.
- This documentation update itself advances the PR head and therefore requires a fresh exact-head secret scan before the new head can be called scanned.
