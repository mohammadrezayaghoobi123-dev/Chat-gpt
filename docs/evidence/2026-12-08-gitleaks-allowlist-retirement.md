# Exact Legacy Gitleaks Allowlist Retirement — PR #611

Date: 2026-12-08
Pre-retirement exact scan head: 11e2f2e2bab12dc87a7f2fc5eedd7fc05c7be75b
Trusted immutable baseline: 919b19ca3d3887352cdef06b03c668ead04fbce7
Scanner: Gitleaks 8.30.1

## Evidence for retirement

The first PR #611-specific necessity-matrix execution ran after a clean full-history baseline and after the 25-coordinate line-exception manifest matched exactly.

Exact workflow run: 47918199613.

Observed results on the exact pre-retirement head:

- Full-history baseline: 8,004 commits scanned, approximately 24.17 MB, no leaks found.
- Line-exception scan: exactly 25 full-coordinate findings matched the committed manifest.
- Legacy matrix: 15 immutable baseline entries examined; 14 entries produced in-scope findings when individually removed; one entry produced no findings after removal.
- Reachable commit census: 8,301 commits.
- Matrix result: NECESSITY_MATRIX_REVIEW_REQUIRED, not PASS.
- The single redundant candidate was the exact entry below.

## Exact retired entry

Description: Synthetic apiKey field value used only to assert sensitive-field rejection in one historical Durable Object test; exact commit, path, rule, and literal line only.

- Commit: 916436f86dc076916bc5588a61b92e710a6680f9
- File: cloud-engineering-connector/cloudflare-test/orchestrator-ledger.test.js
- Rule: generic-api-key
- Predicate: exact historical line containing the synthetic negative-test value apiKey: "must-not-persist"
- Result after individual removal: NO_FINDINGS_AFTER_REMOVAL
- Reachable scoped commits: 1

This is a historical negative-test placeholder, not a production credential. The retirement is limited to this one baseline entry. No other legacy entry, source line exception, rule, path, commit scope, or scanner behavior is changed.

## Validator and matrix controls

The immutable baseline commit remains unchanged. The validator now requires the retired entry to match the complete expected object in the trusted baseline and requires the current configuration to equal all remaining baseline legacy entries exactly. Reintroducing the retired description, changing another legacy entry, or changing the retirement object fails validation.

Post-retirement configuration arithmetic:

- 41 active allowlist entries total.
- 14 active legacy entries.
- 2 synthetic fixture entries.
- 25 exact historical line exceptions.

The necessity runner now removes exactly one of the 14 active legacy entries per variant (41 entries to 40). The line-exception scan removes the 25 exact line entries and retains 16 entries (14 legacy + 2 fixtures).

Expected complete workflow: 16 scans (1 clean baseline + 1 line-exception manifest scan + 14 legacy-removal scans).

No automatic retirement is permitted. A new exact-head run must prove all 14 active legacy entries necessary, verify the 25-coordinate manifest, and keep the baseline scan clean before B8 can be marked PASS.

## Regression coverage and independent review

- Validator checks the retirement object against the exact trusted baseline.
- Integrity tests reject reintroduction and reject any widening of retained legacy entries.
- Matrix tests require exactly 14 one-entry-removal variants and reject reintroduction.
- Orchestration tests require the baseline scan to use the exact repository config and --log-opts=--all before any necessity scan.
- Gitleaks reports remain private to a mode-0700 ephemeral workspace; only safe source coordinates and bounded summaries are emitted.

## Exact post-retirement verification

The final post-retirement run completed successfully on HEAD 63b06eecabc885d90dce931a02a0f63619c44a97.

Workflow run: 47919931503.

Observed exact-head result:
- Full-history baseline: 8,019 commits scanned, approximately 24.19 MB, no leaks found.
- Line-exception manifest: 25 findings matched exactly.
- Legacy necessity: all 14 active entries produced in-scope findings when individually removed.
- Reachable commit census: 8,317.
- NECESSITY_MATRIX_PASS: necessity_scans=15, full_workflow_scans=16.
- Matrix unit tests: 18 passed.
- Gitleaks PR-diff and full-history workflow: success.
- Allowlist integrity workflow: success.
- SonarCloud Quality Gate: success.
- Gitar review: Approved, zero open findings.

The scan accounting is explicit: 15 necessity scans (one line-exception scan plus 14 legacy-removal scans) and one clean baseline scan, for 16 total.

This establishes B8 necessity PASS for this exact source state. Any later change to .gitleaks.toml, the pinned manifest, scanner version, history refs, or orchestration invalidates this exact-head evidence and requires a fresh run.

## Safety boundary

No Main update, merge, secret provisioning, Staging mutation, Production mutation, Cron enablement, or deployment is authorized or performed.
