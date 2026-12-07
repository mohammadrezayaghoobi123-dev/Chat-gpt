# Exact Redundant Gitleaks Allowlist Retirement — PR #616

Date: 2026-12-08
Retirement evidence head: 954ee26097d115cd079ffdfa2677a28d42035122
Full-history workflow run: 47923735040
Trusted immutable baseline: 919b19ca3d3887352cdef06b03c668ead04fbce7
Scanner: Gitleaks 8.30.1

## Decision and exact scope

Retire exactly one legacy global allowlist entry from the active configuration. No other legacy entry, fixture, line exception, rule, path, commit, scanner option, or workflow behavior is changed.

Description: Synthetic apiKey field value used only to assert sensitive-field rejection in one historical Durable Object test; exact commit, path, rule, and literal line only.

Exact immutable-baseline object:
- Commit: 916436f86dc076916bc5588a61b92e710a6680f9
- File predicate: `^cloud-engineering-connector/cloudflare-test/orchestrator-ledger\\.test\\.js$`
- Rule: `generic-api-key`
- Regex target: `line`
- Regex: `apiKey\\s*:\\s*["']must-not-persist["']`
- Condition: `AND`

The validator pins the complete object above against the trusted baseline and rejects reintroduction. The current configuration must equal the immutable baseline's 15 legacy entries minus this one exact object; the other 14 entries remain byte-for-byte/structure-for-structure identical.

## Exact historical source inspection

The immutable source file was fetched at commit `916436f86dc076916bc5588a61b92e710a6680f9`. Its line 396 is:

```javascript
      apiKey: "must-not-be-inspected-before-authentication",
```

This does not match the retired entry's `must-not-persist` line regex. The anchored path predicate matches the exact historical file path. The line regex is syntactically valid but targets the different literal `must-not-persist`, so it does not match the source line at line 396. A regression test now fetches this exact commit/path and asserts that the path predicate matches while the line predicate does not.

Important correction: an earlier PR #611 retirement note described the source literal as `must-not-persist`. That description does not match the immutable source line above and is not relied upon as evidence here. The exact source object and exact PR #616 run are the authoritative evidence for this retirement.

## Exact-head Necessity evidence

PR #616 Full History Secret Scan run `47923735040`, on exact head `954ee26097d115cd079ffdfa2677a28d42035122`, completed with:
- Full-history baseline: 8,034 commits, approximately 24.30 MB, no findings.
- Merge-resolution inventory: 205 covered, 204 eligible, zero unsupported, zero unscanned.
- 25 line-exception findings matched the committed seven-coordinate manifest.
- 15 legacy entries examined individually.
- 14 entries revealed in-scope findings when removed.
- This exact entry revealed no findings after removal: `NO_FINDINGS_AFTER_REMOVAL`.
- Reachable commit census: 8,332.
- Matrix status: `NECESSITY_MATRIX_REVIEW_REQUIRED`, not PASS.

The candidate was therefore independently reproduced on PR #616's own full-history checkout. The result is not inferred from PR #611's different branch or commit census.

## Post-retirement configuration and proof obligations

After removing this one entry:
- 41 active allowlist entries total.
- 14 active legacy entries.
- 2 synthetic fixture entries.
- 25 exact historical line exceptions.
- One line-exception manifest scan plus 14 legacy-removal scans = 15 necessity scans.
- One clean baseline scan plus 15 necessity scans = 16 total full-workflow scans.

No automatic retirement is permitted. The next exact-head workflow must:
1. Keep the full-history baseline clean.
2. Match all 25 manifest identities exactly.
3. Prove all 14 remaining legacy entries necessary, one at a time.
4. Require every scoped commit to be reachable.
5. Fail closed on malformed, duplicate, out-of-scope, or operationally incomplete results.

A new exact-head `NECESSITY_MATRIX_PASS` is required. This document does not claim that post-retirement verification has already passed.

## Safety boundary

No merge to PR #616, PR #613, or `main`; no deployment; no secret provisioning; no Staging or Production mutation.
