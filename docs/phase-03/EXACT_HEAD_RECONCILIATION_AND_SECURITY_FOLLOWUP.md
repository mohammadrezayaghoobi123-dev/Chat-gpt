# Phase 03 — Exact-Head Reconciliation and Security Scan Follow-up

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

Date: 2026-12-16

## Exact candidate identities

- PR #603 HEAD: `8e1776aac0cf2fc9649f43b51614e304b355bfe2`
- PR #683 HEAD: `8440c484f0e7f3ed599561228c6209e50be4477d`
- PR #709 HEAD before this document: `4b72666796f7809feafebb32777bda405a29e371`
- PR #603 and #683 remain OPEN / DRAFT / unmerged.
- Their branches are not interchangeable. No merge, rebase, cherry-pick, or combined-code acceptance is implied.

## Reconciliation count correction

A fresh GitHub changed-filename intersection at the exact current PR heads returned:

- PR #603: 53 changed paths.
- PR #683: 60 changed paths.
- Direct path intersection: 14 paths.

The earlier 41-path figure is retained only as the separate cross-branch inventory reported in PR #705. It is not the direct changed-file intersection of these two current PR heads. Do not subtract 14 from 41 or treat the two counts as the same measurement.

The 14 direct overlaps are:

1. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-admission.test.js`
2. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-clock-highwater.test.js`
3. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-execution-start.test.js`
4. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-readiness.test.js`
5. `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js`
6. `cloud-engineering-connector/orchestrator-ledger.js`
7. `cloud-engineering-connector/orchestrator-worker-identity.js`
8. `cloud-engineering-connector/package.json`
9. `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js`
10. `cloud-engineering-connector/platform-admission-scheduler/worker.js`
11. `cloud-engineering-connector/platform-admission-signer/cloudflare-test/issuance-registry.test.js`
12. `cloud-engineering-connector/test/platform-admission-scheduler.test.js`
13. `cloud-engineering-connector/test/worker.test.js`
14. `cloud-engineering-connector/worker.js`

## Source-level contract findings

### Ledger

- PR #603 Ledger imports and verifies execution-start permits and rejects `RUNNING → VERIFYING` with `ARTIFACT_VERIFICATION_UNAVAILABLE` before protected mutation.
- PR #683 Ledger contains the Registry-specific admission linkage path, Registry terminalization guards returning `REGISTRY_TERMINALIZATION_NOT_READY`, and an Artifact-verification fail-closed guard returning `ARTIFACT_VERIFICATION_UNAVAILABLE`.
- PR #683 also includes Lease-renewal permit handling absent from the inspected PR #603 Ledger.
- These differences make PR #683 the better Registry-aware reconciliation baseline, but do not establish that its branch has been merged, deployed, or independently accepted.

### Scheduler and identity

- PR #683 Scheduler has explicit stored-proof verification and validates Scheduler/Directory proof claims and digests before Ledger admission.
- PR #603 Scheduler's inspected implementation has a narrower proof persistence/dispatch path and is not a drop-in replacement.
- Worker Identity files differ in length and policy surface; do not replace the #683 file wholesale with #603.
- Both candidate Worker entrypoints expose `task_submit`; acceptance of a queued intent is explicitly not Task creation or execution evidence.

### Execution-effect boundary

- Execution-start permits, Worker Assertions, Scheduler Assertions, Directory Receipts, Lease fencing, and authenticated Gateway calls establish bounded authorization/admission facts.
- None of the inspected contracts independently observes or proves the external side effect claimed by a Task.
- No external system-of-record integration or independent effect observer was proven by this source inspection.
- Therefore Registry Terminal Receipt issuance and Scope Lock release remain blocked.

## Exact-head security workflow result for PR #709

Workflow run: `49794822371` — Full History Secret Scan — **FAILURE** on PR #709 HEAD `4b72666796f7809feafebb32777bda405a29e371`.

Completed job: `153411420371` — Gitleaks PR diff and all fetched refs.

Observed:
- PR-range scan step: SUCCESS.
- Merge-resolution scan: completed, 229 covered / 228 eligible / 0 unsupported / 0 unscanned.
- Full-history baseline: FAILED, exit code 2.
- Gitleaks emitted one finding: commit `6cb32e784ead2c2e7604093a8490e4d2cede46c0`, path `security/validate_gitleaks_allowlists.py`, rule `generic-api-key`, coordinates line 458, columns 2–103.
- The flagged historical line is the detector's own generic API-key regular-expression literal, not an ordinary credential configuration line. This makes a self-match plausible, but the finding is not waived or declared a false positive without an independently reproducible triage.
- No secret value is reproduced in this report.
- The workflow stopped at the baseline gate; the allowlist-necessity stage did not run. No full-history security PASS is claimed.

Required next security action:
1. Reproduce the exact finding using the pinned Gitleaks 8.30.1 binary and the exact commit.
2. Establish whether the regex literal itself is the matched material, without exposing matched bytes in logs.
3. If it is a self-match, repair the detector representation or add the narrowest source-derived, commit/path/line/rule-bound exception supported by the allowlist policy; do not use broad path or rule suppressions.
4. Re-run the exact PR #709 HEAD scan and the independent allowlist necessity workflow. A successful baseline alone is not proof that historical exceptions are necessary.

## Disposition

- Phase 03: **BLOCKED**.
- PR #709: OPEN / DRAFT / unmerged.
- No code, schema, migration, key, secret, credential, Worker binding, Main/default branch, Staging, or Production change was made.
- No merge, deployment, terminal ACK, Terminal Receipt, or Scope Lock release was performed.


## Historical Gitleaks fingerprint triage — independently reproduced

**Triage date:** 2026-12-16  
**Historical finding:** commit `6cb32e784ead2c2e7604093a8490e4d2cede46c0`, path `security/validate_gitleaks_allowlists.py`, rule `generic-api-key`, line 458.  
**Pinned rule source:** Gitleaks v8.30.1 source commit `83d9cd684c87d95d656c1458ef04895a7f1cbd8e`, `config/gitleaks.toml`, rule `generic-api-key`.

The exact historical line is the assignment of `GENERIC_API_KEY_RULE_REGEX_SHA256`. Its value is a SHA-256 fingerprint of the public Gitleaks `generic-api-key` detection regular expression. It is not a service credential, bearer token, API key, or authentication secret.

Independent reproduction performed without printing any credential-like matched material:

1. Retrieved the four raw-string fragments used to construct the rule regex from the exact historical source commit.
2. Concatenated the four fragments as UTF-8. The result is 245 bytes.
3. Independently computed SHA-256 over those 245 bytes: `7495022a38032a23021a467d3489c2092ffc4d38de187712c81413ef3cdbf7fa`.
4. Confirmed that the computed digest equals the historical `GENERIC_API_KEY_RULE_REGEX_SHA256` constant.
5. Retrieved the pinned Gitleaks v8.30.1 `generic-api-key` rule and confirmed that its regex is the same concatenated expression.
6. Applied that exact pinned rule expression to the historical line. It matches the line and captures the public rule-fingerprint digest as the candidate secret. The match is therefore a rule self-match caused by storing the rule's own public fingerprint in a variable whose name contains `API_KEY`.
7. The exception is restricted to the exact full historical commit, exact file, exact line expression, and `generic-api-key` rule. It does not disable a rule globally, suppress a path, or cover a commit range.

**Classification:** `PROVEN RULE SELF-MATCH / PUBLIC RULE FINGERPRINT / NOT A CREDENTIAL`.

**Residual control:** The finding remains visible in the historical record. The exception is accepted only because the exact source line and rule fingerprint were independently reproduced. The allowlist-integrity validator binds the exception to the exact historical source line; exact-head CI evidence is recorded separately and must not be generalized to later SHAs.


## Reachable Git archive-content scanner — 2026-12-18

**Implementation HEAD:** \`803d0a1d11493818a7883742218ecf09c1d94892\`  
**PR:** #715, OPEN / DRAFT / NOT MERGED.  
**Scope:** security-only addition to the PR branch; no Main/default-branch, deployment, Worker, schema, migration, credential, or Production mutation.

### Implementation

- Added \`security/scan_archive_blobs.py\`, which enumerates Git blobs reachable from fetched refs, reads the object stream in bounded chunks, detects supported archive/compression signatures, and stages extracted leaf payloads under generated filenames for Gitleaks v8.30.1.
- Supported containers: ZIP and TAR; compressed streams include GZIP, BZIP2, and XZ. Compressed non-TAR payloads are decompressed and scanned as content.
- Enforced limits include 64 MiB per archive blob, 16 MiB per member, 10,000 members per archive, 100,000 total members, nesting depth 4, 128 MiB expanded content per archive, 512 MiB total expanded content, compression ratio 200, 100,000 leaf files, and bounded scan time.
- Encrypted ZIP members, malformed/truncated archives, traversal paths, symlinks/hardlinks/special files, resource-limit violations, and recognized unsupported signatures fail closed.
- Archive members are scanned with Gitleaks default rules in a temporary workspace. Repository allowlists and inline \`gitleaks:allow\` comments are intentionally not applied to archive members; reports and extracted contents remain in the ephemeral workspace and are not uploaded.
- The workflow runs the scanner after the existing full-history baseline and retains the existing PR-range, merge-resolution, full-history, and allowlist-integrity gates.

### Exact-head verification

- Full History Secret Scan run \`50382146496\`: SUCCESS on exact HEAD \`803d0a1d11493818a7883742218ecf09c1d94892\`.
- Gitleaks Allowlist Integrity run \`50382146379\`: SUCCESS on the same exact HEAD.
- PR-range scan: SUCCESS.
- Merge-resolution scan: \`covered=240\`, \`eligible=239\`, \`unsupported=0\`, \`unscanned=0\`.
- Full-history inventory: \`commits=10342\`, \`eligible=10232\`; Gitleaks coverage parity: \`10232\`; baseline PASS.
- Archive scanner: \`ARCHIVE_SCAN_COMPLETE archives=0 members=0 leaf_files=0 expanded_bytes=0\`. No archive blob was present in the reachable Git object snapshot, so no real repository archive member was extracted in this run.
- Archive integration tests: 9/9 PASS, including historical ZIP secret detection, nested ZIP-in-TAR.GZ detection, encrypted ZIP, traversal, corrupt ZIP, TAR symlink, expansion-ratio limit, unsupported signature, and clean ZIP/TAR.GZ without extension reliance.
- Allowlist necessity remains \`UNKNOWN / NOT RUN\`; no necessity PASS is claimed.

### Explicit coverage limits and residual risks

- The scanner covers Git blobs reachable from refs fetched into this checkout. Git LFS payloads, submodule object databases, and objects unreachable from refs are outside this implementation's scope.
- The scanner recognizes the documented supported signatures and several common unsupported archive signatures and fails closed on those recognized unsupported formats. It does not claim universal recognition of every archive/container format or self-extracting ZIP variant.
- The archive-member scan currently uses Gitleaks default rules. The current repository Gitleaks configuration extends the defaults and contains allowlists rather than additional custom detection rules; future custom-rule additions must be reflected in this scanner.
- Because the current reachable object snapshot contained zero archives, the real-repository result proves enumeration and successful completion, while archive extraction and secret detection are evidenced by synthetic integration tests only.

**Disposition:** archive-content scanning is implemented and its exact-head CI gates pass; this closes the previously explicit zero-archive-depth coverage gap for the supported signatures and stated Git-object scope. It does not qualify unrecognized formats, LFS/submodule payloads, allowlist necessity, independent Task-effect evidence, Artifact Authority, per-user identity, or live deployment. Phase 03 remains BLOCKED and Phase 04 remains NO-GO.
