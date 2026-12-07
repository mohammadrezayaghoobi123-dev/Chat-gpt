# Atomic Integration Candidate — Hostile Review and Verification Record

- Review date: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Candidate branch: `integration/candidate-20261207`
- Candidate head reviewed: `ff4041ab54aabb52b71dfff2d7362a140e43122a`
- Last source/test change SHA: `bae5104b57673374523c15bf610c4fc377f1198e` (subsequent commits through `ff4041ab...` changed documentation only)
- Validation PR: #608, Open / Draft / Unmerged
- PR base: `feat/tenant-directory-revocation-final-20261206` at PR #605 HEAD `971f5b0216756d11b21d512471659a5b764119fa`
- No `main` update, merge, deployment, live migration, Cloudflare resource mutation, or secret-value access was performed.

## 1. Verification evidence

Exact-head Cloud Engineering Connector CI:
- Workflow run: `47771752697`
- Head SHA: `ff4041ab54aabb52b71dfff2d7362a140e43122a`
- Conclusion: SUCCESS
- Node test runner: 259 passed, 0 failed.
- Vitest: 38 files passed, 341 tests passed, 0 failed.
- Platform Admission Signer Durable Object suite: 7 passed, 0 failed.
- Platform Admission Scheduler Durable Object suite: 9 passed, 0 failed.
- Platform Admission Signer Durable Object suite: 1 file, 7 tests passed.
- Platform Admission Scheduler Durable Object suite: 1 file, 9 tests passed.
- JavaScript syntax checks passed for the configured source/test files.
- Wrangler dry-runs passed for:
  - Platform Admission Directory Signer default configuration
  - Platform Admission Scheduler default configuration
  - Platform Admission Scheduler Staging configuration
  - Platform Admission Signer default configuration
  - Parent Worker default configuration
  - Parent Worker Staging configuration

The dry-runs validate configuration/build resolution only. They do not prove that live Cloudflare resources, secrets, namespaces, or deployed Worker versions exist or match. The staging post-deploy smoke job was skipped because no deployment was performed.

## 2. Test-driven Completion Evidence findings

The test-only candidate first produced the expected RED result:
- Invalid evidence signature was accepted by the pre-integration Ledger path.
- A validly signed evidence attestation with a content digest different from the immutable review request was accepted by the pre-integration path.

After implementation, the exact-head CI suite passed:
- Invalid signature is rejected before Reviewer JTI consumption and before Task, Receipt, Lease, or Outbox mutation.
- Digest mismatch is rejected before JTI consumption and state mutation.
- The report is serialized and parsed into a private snapshot before asynchronous verification.
- A dedicated mutation-race test changes the caller-owned report while WebCrypto verification is suspended; the submitted receipt retains the original signed `SUPPORTED` snapshot and its original evidence digest.

## 3. Platform Admission hostile checks

Source-level tests and candidate CI cover:
- Scheduler assertion is minted only from the scheduled-event path; intake HTTP cannot mint it.
- Scheduler proof signature, issuer, audience, expiry, request binding, and replay constraints.
- Directory Signer rejects forged Scheduler proof before TenantDirectory authorization.
- Directory Signer checks current membership and project policy; membership-version changes fail closed.
- Platform Signer rejects caller-supplied trust keysets and uses Worker-owned key configuration.
- Platform Signer verifies Scheduler and Directory proofs independently.
- Durable issuance registry makes idempotent retries return the exact persisted Grant and rejects concurrent duplicate issuance.
- Revoked and verify-only keys obey status and grace-period rules.
- Keyset rollback and same-version fingerprint substitution are rejected.
- Ledger Grant verification binds principal, tenant, project, Task, task digest, request digest, action, resource digest, idempotency digest, input hash, admission ID, proof digests, expiry, and signer keyset version.
- Ledger transaction rolls back Task, Admission Receipt, Outbox, Claim Candidate, one-time assertion, and keyset state on injected persistence failure.
- Ledger v26 migration preserves v25 revocation state, is idempotent, and rolls back schema objects if the migration marker write fails.
- Readiness fails closed if a keyset trigger is missing or its definition is weakened.

## 4. Identity boundary

The current MCP integration authenticates as `service:shared-mcp-bearer`. It is explicitly a shared service principal, not a human user identity. The caller-supplied tenant ID is only a selector; the Worker resolves the service principal's current membership in the shared TenantDirectory and checks project policy before creating the signed intent.

**Limitation:** this establishes service-level tenant authorization, not per-human attribution. Per-human identity and audit require an upstream authenticated issuer/subject that is distinct per user; the current shared bearer does not provide that.

## 5. Secret scanning and unresolved security blocker

The full-history workflow run:
- Run: `47771752709`
- Conclusion: FAILURE
- Pull-request change-range scan: no leaks found.
- Merge-resolution diff scan: completed successfully.
- Reachable-ref/full-history scan: one baseline finding.

Safe finding coordinates:
- Rule: `generic-api-key`
- Commit: `3694e1ada1f02acead5eba2e3343153489c00f60`
- File: `docs/project-state/LIVE_REVALIDATION_2026-12-07.md`
- Range: line 112, columns 12–75

No secret value was read, printed, copied, or included in this report. The finding has not been established as either a real credential or a false positive. It is therefore **UNKNOWN** and blocks full-history security clearance. Do not add a Gitleaks allowlist entry without evidence that the value is non-secret. If it is real, the owning credential must be revoked/rotated and the repository-history remediation handled through an explicit security process.

The separate Gitleaks Allowlist Integrity workflow was not observed on this candidate head; its status is UNKNOWN.

## 6. Findings by epistemic status

| Finding | Status | Basis |
|---|---|---|
| Completion Evidence signature and digest enforcement | PROVISIONALLY SUPPORTED | RED→GREEN regression tests and exact-head CI |
| Immutable review-report snapshot under asynchronous mutation | PROVISIONALLY SUPPORTED | Dedicated race test and exact-head CI |
| Scheduler → Directory Signer → Platform Signer proof chain | PROVISIONALLY SUPPORTED | Worker tests, signer/scheduler Durable Object suites, Wrangler dry-runs |
| Ledger admission keyset monotonicity and versioned receipts | PROVISIONALLY SUPPORTED | v26 migration, rollback, weakened-trigger, and keyset tests |
| TenantDirectory v11 + Ledger v26 source migration compatibility | PROVISIONALLY SUPPORTED | Migration and full Worker/DO tests |
| Shared service principal's tenant membership authorization | PROVISIONALLY SUPPORTED | Worker and Directory Signer tests |
| Per-human identity and attribution | UNKNOWN / NOT PROVIDED | Shared bearer maps all callers to one service principal |
| Historical generic-api-key finding | UNKNOWN | Gitleaks safe coordinates only; value not inspected |
| Live Cloudflare secrets and bindings | UNKNOWN | No live configuration reads |
| Durable Object namespace/migration parity in Cloudflare | UNKNOWN | No live resource inspection |
| Deployed Worker SHA parity | UNKNOWN | No deployment or live version check |
| Staging load, contention, crash, and recovery behavior | UNKNOWN | No staging deployment/load test |
| Cross-repository Backend/MCP Hub/OpenClaw contract parity | UNKNOWN | Not validated in this candidate |

## 7. Decision

The isolated candidate is **not merge-ready**. Source-level integration tests and Wrangler dry-runs are green, but full-history secret scanning fails on one unresolved historical finding, Gitleaks Allowlist Integrity is unverified, and live runtime parity remains unknown.

Keep PR #608 in Draft. Do not merge, deploy, run live migrations, or claim Production readiness. The candidate may continue through source-level work while the historical finding and runtime-verification gates remain open.


## 8. Parent synchronization and revalidation addendum — 2026-12-07

The candidate was synchronized with the current PR #605 parent using merge commit `da03977abf9ee889ed4a321379ab3ab22e555456`.

- First parent: `548ceebd8eaa0e60177f4b72d786597c76517d61`
- Second parent: `b0c929ed2fa1b428d3e667fce6f5b89cb5ca9848`
- The single overlapping source file, `cloud-engineering-connector/orchestrator-ledger.js`, was merged by applying all 20 candidate patch hunks to the current parent file. The patch engine required a unique exact context match for every hunk and aborted on ambiguity.
- The resulting file was checked for both parent revocation/Lease-renewal behavior and candidate Completion Evidence / Admission-keyset behavior.
- All 44 candidate PR paths were overlaid on the parent tree; no candidate path was missing and no candidate deletion/rename was present.
- The resulting branch compares as 71 commits ahead and 0 behind the current PR #605 branch; 44 candidate files differ from that base.
- PR #608 remains Draft / Open / Unmerged. No Main, Production, Staging, Cloudflare resource, or secret value was modified.

Parent PR #605 was independently green on exact head `548ceeb...`: Cloud Engineering Connector CI SUCCESS, Gitleaks Allowlist Integrity SUCCESS, and Full History Secret Scan SUCCESS. The parent branch also gained a dedicated version-2 TenantDirectory signer assertion for `signLeaseRenewalPermit` and an operation-specific Ed25519 signing path. These parent changes were preserved in the merge tree.

Candidate-specific Cloud Engineering Connector CI and Full History Secret Scan were queued/running on `da039...` at the time of this addendum. Until both finish successfully on the final candidate SHA, this synchronization is structurally verified but not yet CI-cleared.


## 9. Final exact-head verification — 2026-12-07

The candidate was revalidated after parent synchronization. On head `0c8dd03bd6c127e24321ead52c5272a16508c43c`, Cloud Engineering Connector CI run `47777938037` and Full History Secret Scan run `47777937318` both completed SUCCESS. The Node runner passed 259/259; Vitest passed 345/345 across 38 files; Signer and Scheduler Durable Object suites passed 7/7 and 9/9; six Wrangler dry-runs passed. The full-history workflow also completed both merge-resolution diff coverage and fetched-ref/reachable-commit scanning. The exact policy/validator/test blobs match the parent PR #605 head whose Gitleaks Allowlist Integrity workflow passed. PR #608 remains Draft and unmerged. Staging smoke was skipped because no deployment occurred.

The cross-repository findings remain open: Backend semantic search returns 501; shared Tenant identity is not yet a verified end-to-end runtime contract; and the lease-renewal Directory reservation/Ledger consumption protocol is incomplete. Green candidate CI does not close those architectural gates.
