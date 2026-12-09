# Gitleaks Necessity Manifest Review — PR #611 Baseline

Date: 2026-12-08
Reviewed PR #611 source: 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f
Manifest: security/gitleaks-necessity-manifest.json
Scanner version required by CI: Gitleaks 8.30.1

## Decision and scope

The committed manifest contains 25 full-coordinate Gitleaks finding identities. Each record contains exactly the seven identity fields: Commit, File, RuleID, StartLine, StartColumn, EndLine, and EndColumn. It contains no Secret, Match, Line, author, email, date, or commit-message data.

The 25 source identities match the exact 25 pinned entries in EXPECTED_LINE_EXCEPTIONS at the reviewed PR #611 source SHA. The two later-added historical Gitleaks behavior fixtures are pinned independently:
- Commit 61b8d4cbab25414695f51fc1569b9e7f2155f003, security/tests/test_gitleaks_allowlist_behavior.sh, line 11, columns 2–42.
- Commit 3c54bb9e2c7e211c70dfaa1597ad7372e73186c1, security/tests/test_gitleaks_allowlist_behavior.sh, line 11, columns 1–25.

Both source lines were fetched from their exact immutable commits. They are deterministic synthetic test fixtures, not production credentials. Each has a separate exact commit/path/line exception; neither exception broadens the other.

The earlier 23 records were independently reviewed in the 2026-12-07 manifest review evidence. The two additional records above were introduced during later full-ref revalidation and are separately identified in the 2026-12-07 allowlist-retirement evidence. This document consolidates the 25-record state for PR #611; it does not claim that a new Gitleaks discovery scan has already run on PR #611's current HEAD.

## Exact configuration arithmetic

At PR #611 source SHA 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f:

- Total active Gitleaks allowlist entries: 42.
- Immutable legacy entries: 15.
- Synthetic historical fixture entries: 2.
- Exact historical line exceptions: 25.

The line-exception discovery variant removes exactly the 25 line exceptions and retains 17 entries (15 legacy + 2 synthetic fixtures). Its Gitleaks 8.30.1 full-history report must match all 25 manifest identities exactly.

The legacy necessity matrix then runs 15 variants. Each variant removes exactly one immutable legacy entry from the 42-entry configuration and retains 41 entries. Every finding revealed by a variant must match every active predicate of the one removed entry. A zero-finding result is a redundant-candidate review gate, not a PASS. Out-of-scope findings, malformed identities, duplicate identities, unreachable scoped commits, or scanner operational errors fail closed.

Therefore the expected complete sequence for this branch is:
1. One clean full-history baseline scan.
2. One line-exception discovery/manifest comparison scan.
3. Fifteen single-legacy-entry removal scans.

Expected full workflow total: 17 scans (16 necessity scans plus one baseline scan). The 16-scan total previously reported for PR #610 belonged to a different configuration with one legacy entry already retired and only 14 active legacy entries. It must not be copied to this branch without the exact retirement being present and re-proven.

## Independent review and execution boundary

The manifest is an identity oracle, not the necessity result. Necessity is established only when the exact-head workflow executes the full sequence and reports all 15 active legacy entries as necessary, with no redundant candidates and a clean baseline.

The matrix runner uses the repository-pinned Gitleaks executable in a private .tools directory, stores unredacted scan reports only in a mode-0700 ephemeral workspace, and emits only bounded redacted-safe coordinates/summary data. Stop-word allowlist predicates are not reimplemented; the runner fails closed if one appears.

No allowlist is automatically retired by this runner. Any redundant candidate requires source review, exact trusted-baseline comparison, a separately scoped retirement change, and a fresh exact-head matrix run.

## Non-authorization

This evidence does not authorize merge, Main mutation, secret creation, Staging mutation, Production mutation, Cron, deployment, or tenant operation. The result remains pending the exact-head GitHub Actions execution.

## Post-review retirement update

The 42-entry / 15-legacy arithmetic above is the exact pre-retirement snapshot at source SHA 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f. A subsequent PR #611-specific necessity run identified one exact redundant legacy entry; it has now been retired under the immutable-baseline validator. The current candidate configuration is 41 entries: 14 active legacy entries, 2 synthetic fixtures, and 25 exact line exceptions. The corresponding full workflow is 16 scans. See docs/evidence/2026-12-08-gitleaks-allowlist-retirement.md for the retirement evidence and exact-head rerun gate.
