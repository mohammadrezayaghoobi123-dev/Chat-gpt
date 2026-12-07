# Atomic Integration Candidate — Source Baseline

- Inspection date: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Candidate branch: `integration/candidate-20261207`
- Candidate parent: PR #605 HEAD `971f5b0216756d11b21d512471659a5b764119fa`
- Candidate plan commit: `aa5ae5995bc0426aa2f5f0899dfa0fd84a0fee6b`
- Main baseline used by source PRs: `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`
- Production, deployment, live migration, and secret access authorization: NONE
- Method: GitHub exact-ref PR metadata, changed-file inventories, source/blob reads, commit comparisons, and exact-head workflow lookup.
- Secret handling: no secret values requested, read, copied, or printed.

## 1. Candidate provenance

The candidate branch was created from the exact PR #605 head:
`971f5b0216756d11b21d512471659a5b764119fa`.

The first candidate commit adds only the implementation plan:
`aa5ae5995bc0426aa2f5f0899dfa0fd84a0fee6b`.

No source code, Worker configuration, test, database, or runtime resource has been changed in the candidate at this baseline point.

## 2. Source PR inventory

| PR | Base branch | Base SHA | Head branch | Head SHA | State |
|---|---|---|---|---|---|
| #560 | `fix/ledger-task-admission-atomic-v15-20261203` | `b32a6f4a0385a75dc323265b1957dd6fb82b4559` | `feat/coordinated-key-lifecycle-v1` | `f13db7861fec78e19263ab2c0088b089d0944133` | Open / Draft |
| #573 | `integration/acceptance-contract-current-parent-20261204` | `04c191731ccc414ba913bb5759c0dfb051e02858` | `feat/ledger-completion-evidence-attestation-20261204` | `521c09a6209f0ca7dc3298e23ad88eeae1ee7bd0` | Open / Draft |
| #575 | `feat/atomic-review-submission-20261204` | `6be14d4210c0d4fc18a0b987b4ce4b259c813008` | `feat/atomic-membership-revocation-fence-20261204` | `5525cd44979b67fc42a3a74575f8a8181c4cd954` | Open / Draft |
| #599 | `main` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | `feature/platform-admission-scheduler-worker-20261205` | `09466508d025ac3cc3ec6558e83f19872274cc3d` | Open / Draft |
| #605 | `feat/atomic-membership-revocation-fence-20261204` | `5525cd44979b67fc42a3a74575f8a8181c4cd954` | `feat/tenant-directory-revocation-final-20261206` | `971f5b0216756d11b21d512471659a5b764119fa` | Open / Draft |

All five PRs were reported mergeable by GitHub at inspection, but none was merged. Mergeable is metadata, not semantic compatibility.

## 3. Exact source blob inventory

### PR #605 candidate base

| File | Blob SHA | Observed contract |
|---|---|---|
| `identity/tenant-directory.js` | `3eba10769c12b97c6067a4367be41263f39bae27` | TenantDirectory schema through v11; membership authorization epochs and revocation finalization |
| `orchestrator-ledger.js` | `6658c817e8640bd689ccbaa3f9fc6d98957a74ca` | Ledger schema through v25; completion review v22-v24; membership authorization fences and revocation receipts v25 |
| `identity/tenant-context.js` | `e37f6db402505f028f367f15294b72d4ccc876f9` | Principal resolution and tenant-context resolution entrypoints |
| `wrangler.toml` | `5a5240f9293191552525ebb9aaae56372ff4b635` | Parent Worker bindings; no Platform Admission Scheduler Service Binding |
| `package.json` | `ead09e7b9db1748ca6573c0e5506694d2ff745a7` | Node and Durable Object test scripts; no dedicated Platform Admission Scheduler/Signer test scripts |

### PR #573 Completion Evidence source

| File | Blob SHA | Observed contract |
|---|---|---|
| `orchestrator-completion-evidence.js` | `e1fddf387a6486943ab4eec3d32cbde20a855f0c` | Bounded unique-JSON parser; issuer/keyset policy; Ed25519 evidence verification; fixed audience |
| `cloudflare-test/orchestrator-ledger-review-submission.test.js` | `c65d8ab7b360935c4a00f394cef184fe49350d21` | Invalid signature rejected before JTI/state mutation; content digest mismatch rejected |

### PR #599 Platform Admission source

| File | Blob SHA | Observed contract |
|---|---|---|
| `platform-admission-scheduler/worker.js` | `df7391e46888de595f4e15a69028b50e4fc1133a` | Durable intent queue; HMAC-authenticated intake; scheduled-only Scheduler assertion path |
| `platform-admission-scheduler/wrangler.toml` | `628ba21f03b3c77b411b7a3daa3f5209aca19a00` | Cron trigger, Queue DO, Directory Signer, Platform Signer, Ledger bindings |
| `platform-admission-directory-signer/worker.js` | `1d708daba2287e3620cf76b382dfb742f07cd801` | Scheduler proof verification and scoped Directory Policy Receipt |
| `platform-admission-directory-signer/wrangler.toml` | `f62b583d94304fc22bf4ac9f4b8b104bf15e4b6e` | TenantDirectory service binding |
| `platform-admission-signer/worker.js` | `f0e28a28c9f49cd73ccc4862b8534b6622e9e3a5` | Independent Grant signer; three keysets; durable issuance registry; rollback/fingerprint checks |
| `platform-admission-signer/wrangler.toml` | `1193dabead270338d064038503ba0a6bccd277f4` | Issuance Registry Durable Object |
| `wrangler.toml` | `651a01b89f65a86aa01fa93f37ea2953ff67c5e4` | Parent Worker binds `PLATFORM_ADMISSION_SCHEDULER` |
| `package.json` | `b22e453d5e190b970b6d1d948d33d048ad48257d` | Dedicated Scheduler and Signer Vitest scripts included |

## 4. Branch divergence evidence

- PR #599 HEAD vs PR #605 HEAD: GitHub Compare reports `diverged`, 246 commits on the #605 side and 140 on the #599 side; 41 changed-file records were returned by the compare endpoint.
- PR #573 HEAD vs PR #605 HEAD: GitHub Compare reports `diverged`, 53 commits on the #605 side and 18 on the #573 side.
- These ahead/behind values describe commit ancestry only. They are not counts of textual conflicts or semantic conflicts.
- Whole-branch merge or cherry-pick is not approved by this baseline.

## 5. Exact-head workflow evidence

At the time of inspection, PR #599 HEAD and PR #605 HEAD each had three completed successful workflows:
- Cloud Engineering Connector CI
- Full History Secret Scan
- Gitleaks Allowlist Integrity

This is per-branch evidence only. No combined candidate CI had run at baseline. It does not prove runtime bindings, key provisioning, deployed versions, or live Durable Object namespace parity.

## 6. Known integration gaps

1. PR #605 parent `wrangler.toml` lacks the `PLATFORM_ADMISSION_SCHEDULER` Service Binding present in PR #599.
2. PR #605 lacks the three Platform Admission Worker directories and their dedicated Wrangler configurations.
3. PR #605 package scripts do not run the dedicated Platform Admission Scheduler and Signer suites.
4. PR #605 Ledger admission contract uses a simpler TenantDirectory-issued Grant model than the three-proof Platform Admission chain in PR #599.
5. PR #605 does not contain the PR #573 Completion Evidence verifier module and its two evidence-specific negative tests.
6. The #573 review tests and #605 membership/revocation changes overlap in `orchestrator-ledger.js` and review-submission tests; semantic reconciliation is required.
7. Tenant identity and membership must be verified from trusted issuer/subject and current shared TenantDirectory state; client tenant selectors are not authorization facts.
8. Cloudflare live resource/secret parity is UNKNOWN; no live platform reads or mutations were performed in this phase.

## 7. Decision labels

- **PROVISIONALLY SUPPORTED:** the exact source blobs above implement the described source-level behavior and the corresponding source PR CI was green at inspection.
- **DISPUTED:** the #599 and #605 admission trust contracts differ and are not yet proven equivalent.
- **UNKNOWN:** live bindings, secrets presence, namespace identity, deployment versions, and combined Candidate test results.
- **REJECTED:** using either #599 or #605 as a complete substitute for the other without preserving the missing capabilities.

## 8. Safety invariants

No PR was merged. No default branch was updated. No source code was modified in this candidate baseline commit. No Cloudflare resources, secrets, environment variables, namespaces, Durable Objects, routes, or deployments were changed. No live database migration or tenant-data mutation was performed.


## 9. Candidate test-first slice and execution blocker

- Test-only commit: `9217865c984117b4677adac80d9dc9c3ee3dbad9`.
- Changed test: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-review-submission.test.js`.
- New cases:
  - Invalid Completion Evidence signature must be rejected before Reviewer JTI consumption or Ledger mutation.
  - Validly signed Completion Evidence with a content digest different from the immutable review request must be rejected without state mutation.
- New test helper uses generated Ed25519 test keys and synthetic issuer `trusted-evidence-authority`; no production secret is present.
- Draft validation PR: #608, head `integration/candidate-20261207`, base `feat/tenant-directory-revocation-final-20261206` at `971f5b0216756d11b21d512471659a5b764119fa`.
- PR #608 is Open / Draft / Unmerged. It is not targeted at `main`.
- Workflow lookup for test-only commit `9217865c984117b4677adac80d9dc9c3ee3dbad9` returned zero runs for both `push` and `pull_request`; combined commit status also returned no checks.
- The GitHub connector can read and write repository content and PR metadata, but the available GitHub actions in this session expose no `workflow_dispatch` operation. The local execution container cannot resolve `github.com`, so a local clone and Node/Vitest run are unavailable.
- Therefore the required RED result has **not** been observed. The two tests are committed as test-first candidates, but they are NOT yet proven failing. No Completion Evidence production code has been changed. TDD gate remains closed until a real test run is available.

## 10. Current candidate status

- Candidate branch HEAD at evidence update: the latest commit on `integration/candidate-20261207` (see PR #608 head SHA for the authoritative current value).
- Completed: isolated branch creation, implementation plan, source baseline, and two test-first Completion Evidence cases.
- Blocked: targeted RED run, Completion Evidence implementation, Platform Admission port, migration reconciliation, and candidate-wide CI/hostile acceptance.
- Ruling: do not write Completion Evidence production code until the test-only candidate has an observed RED result — reason: the project TDD rule requires evidence that the regression test detects the missing behavior; cost if this ruling is wrong is delayed implementation, whereas proceeding without RED risks false-positive tests and unverified security behavior.


## 11. Platform Admission, migration, and final CI evidence

### Integrated source components

The candidate now contains:
- `orchestrator-admission.js` with Scheduler Assertion + Directory Policy Receipt verification, Platform Admission Grant issuance, request/proof digests, keyset status, and keyset fingerprint validation.
- `platform-admission-scheduler/worker.js` and its Durable Object queue.
- `platform-admission-directory-signer/worker.js`.
- `platform-admission-signer/worker.js` and durable issuance registry.
- Parent Worker routing through the private `PLATFORM_ADMISSION_SCHEDULER` service binding.
- Parent/default and staging service bindings; child Wrangler configs for Scheduler, Directory Signer, and Platform Signer.
- Ledger schema v26, preserving TenantDirectory v11 and Ledger v25 revocation state, and adding monotonic Admission keyset state plus `signer_keyset_version` on immutable Admission Receipts.
- Operations and key-custody documentation with configuration names only; no secret values.

### Final code/test SHA and CI

- Last source/test SHA: `bae5104b57673374523c15bf610c4fc377f1198e`.
- Documentation-only commits followed; no source or test files changed after that code/test SHA.
- Exact-head CI run on documentation head `ff4041ab54aabb52b71dfff2d7362a140e43122a`: `47771752697`, SUCCESS.
- Node tests: 259 passed, 0 failed.
- Vitest: 38 files, 341 tests passed, 0 failed.
- Platform Admission Signer Durable Object tests: 7 passed.
- Platform Admission Scheduler Durable Object tests: 9 passed.
- JavaScript syntax checks and six Wrangler dry-runs passed (Directory Signer, Scheduler default/staging, Platform Signer, parent default/staging).
- Post-deploy Staging smoke was skipped because no deployment occurred.

### Full-history secret scan

- Exact candidate scan run: `47771752709`, on `ff4041ab54aabb52b71dfff2d7362a140e43122a`.
- PR change-range Gitleaks scan: clean.
- Two-parent merge-resolution diff scan: clean.
- Reachable-ref/full-history scan: failed on one historical finding:
  - Rule: `generic-api-key`
  - Commit: `3694e1ada1f02acead5eba2e3343153489c00f60`
  - File: `docs/project-state/LIVE_REVALIDATION_2026-12-07.md`
  - Range: line 112, columns 12–75
- The value was not read or reproduced. The finding remains UNKNOWN (real credential vs false positive). No allowlist entry was added.
- The separate Gitleaks Allowlist Integrity workflow did not produce a result on this candidate; status UNKNOWN.

### Identity limitation

The root MCP Worker tests verify that the authenticated principal is `service:shared-mcp-bearer`, not a human user. The caller-supplied tenant ID is only a selector and is checked against the shared service principal's current TenantDirectory membership and project policy. This is service-level tenant authorization; it is not per-human attribution.

### Acceptance state

- Source-level integration and all candidate Node/Vitest/Worker/DO tests: PROVISIONALLY SUPPORTED.
- Full-history secret clearance: BLOCKED by the UNKNOWN historical finding.
- Gitleaks Allowlist Integrity: UNKNOWN.
- Live Cloudflare bindings, secrets, Durable Object namespace parity, deployed SHA parity, and staging load/recovery: UNKNOWN.
- Main, Production, live Staging, and secrets remain unchanged.


## 12. Parent synchronization addendum — 2026-12-07

The original baseline above is historical. The candidate was subsequently synchronized with the then-current PR #605 parent using a two-parent merge commit.

- Parent PR #605 head at synchronization: `548ceebd8eaa0e60177f4b72d786597c76517d61`
- Candidate head before synchronization: `b0c929ed2fa1b428d3e667fce6f5b89cb5ca9848`
- Synchronization merge commit: `da03977abf9ee889ed4a321379ab3ab22e555456`
- Merge parents: PR #605 head first, candidate head second
- Candidate-only changed paths applied: 44
- Overlapping path: `cloud-engineering-connector/orchestrator-ledger.js`
- Ledger merge: 20 patch hunks applied against the current parent file; parent revocation-receipt and Lease-renewal fence markers and candidate Completion Evidence / Admission-keyset markers were all rechecked.
- Branch comparison after synchronization: 71 commits ahead, 0 behind, 44 changed files relative to the current PR #605 base branch.
- PR #608 remains Draft / Open / Unmerged; GitHub reports mergeable true.
- PR #605 exact-head CI: SUCCESS; Gitleaks Allowlist Integrity: SUCCESS; Full History Secret Scan: SUCCESS on `548ceeb...`.
- Candidate CI and Full History Secret Scan on `da03977...` were still running at the time of this addendum. Post-deploy Staging smoke remains skipped because no deployment occurred.

This synchronization changed only the candidate branch. It did not merge PR #608, update Main, deploy Workers, or mutate live resources.


## Final exact-head verification — 2026-12-07

- Final evidence head at this verification: `0c8dd03bd6c127e24321ead52c5272a16508c43c`.
- Cloud Engineering Connector CI run `47777938037`: SUCCESS. Node test runner: 259 passed / 0 failed. Vitest: 38 files, 345 tests passed / 0 failed. Platform Admission Signer Durable Object: 7 passed; Scheduler Durable Object: 9 passed. Syntax checks and six Wrangler dry-runs passed.
- Full History Secret Scan run `47777937318`: SUCCESS. PR change-range scan, exact allowlist binding tests, merge-resolution scanner tests, every two-parent merge-resolution diff, and every fetched ref/reachable commit scan all completed successfully.
- Parent PR #605 head `548ceebd8eaa0e60177f4b72d786597c76517d61`: Cloud Engineering Connector CI, Gitleaks Allowlist Integrity, and Full History Secret Scan all SUCCESS.
- Candidate and parent blobs for `.gitleaks.toml`, `security/validate_gitleaks_allowlists.py`, and `security/tests/test_gitleaks_allowlist_integrity.py` are identical; therefore the parent's exact-head Allowlist Integrity result applies to the unchanged policy/validator/test content in this candidate.
- PR #608 remains Draft / Open / Unmerged; branch comparison against the current PR #605 base is 76 commits ahead, 0 behind, with 44 candidate-changed files.
- Staging post-deploy smoke remains skipped; no deployment or live resource mutation occurred.

This verification applies to the listed SHA only. The subsequent documentation-only evidence commit must receive its own exact-head CI and Full History Secret Scan before it can be called verified.
