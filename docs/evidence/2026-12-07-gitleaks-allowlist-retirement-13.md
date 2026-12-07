# Gitleaks Allowlist Retirement — Historical Synthetic API-Key Placeholder

- Date: 2026-12-07
- PR: #610
- Trusted baseline: `919b19ca3d3887352cdef06b03c668ead04fbce7`
- Necessity scan head: `602b8dcfe8bd227161cfb6ef8484f93af6ea34aa`
- Full History Secret Scan run: `47854542456`

## Exact scope retired

Only this trusted-baseline entry is retired:

- Description: `Synthetic apiKey field value used only to assert sensitive-field rejection in one historical Durable Object test; exact commit, path, rule, and literal line only.`
- Commit: `916436f86dc076916bc5588a61b92e710a6680f9`
- File: `cloud-engineering-connector/cloudflare-test/orchestrator-ledger.test.js`
- Rule: `generic-api-key`
- Match: the historical negative-test placeholder `apiKey: "must-not-persist"`

The source value is a synthetic negative-test placeholder, not a credential. The entry was scoped to one commit, one file, one rule, and one literal line pattern.

## Evidence and decision

The complete-history necessity matrix examined 15 legacy entries over 8,179 reachable commits and 16 scan variants. Fourteen entries produced findings when individually removed and remain unchanged. The exact entry above produced `NO_FINDINGS_AFTER_REMOVAL`; the run reported:

`NECESSITY_MATRIX_REVIEW_REQUIRED line_exception_findings=23 legacy_entries_examined=15 necessary=14 redundant_candidates=1 reachable_commits=8179 total_scans=16`

The baseline secret scan itself passed with an empty report. The matrix failure was an explicit review gate for a redundant allowlist, not a detected secret.

Decision: retire only the exact baseline entry above. Keep the immutable baseline commit unchanged; encode this single retirement in `RETIRED_LEGACY_ALLOWLISTS`, validate its full object against the trusted baseline, and reject reintroduction or any other baseline drift. The 14 remaining legacy allowlists and the original 23 line exceptions remain unchanged; a later newly reachable historical test fixture required two additional exact line exceptions, documented below.

## Acceptance checks

- Current `.gitleaks.toml` contains 39 entries (one fewer than the prior 40).
- Integrity validation accepts only the exact retirement and rejects reintroduction.
- Necessity matrix evaluates 14 active legacy entries, each by removing exactly one entry.
- Full History Secret Scan must finish with 14/14 necessary entries, zero redundant candidates, and no secret findings before this PR can pass its security gate.

No Main baseline, secret, live environment, or deployment was changed.


## Additional exact line exception discovered during ref revalidation

- Commit: `61b8d4cbab25414695f51fc1569b9e7f2155f003`
- File: `security/tests/test_gitleaks_allowlist_behavior.sh`
- Finding: `generic-api-key`, line 11, columns 2–42
- Classification: a synthetic API-key-shaped test fixture used only by the historical Gitleaks allowlist behavior test; no production credential use was found in the test context.
- Control: one new line-target allowlist bound to the exact commit, path, rule, and complete source line. No wildcard commit, broader path, or value-only exception was added.
- The original 23 line exceptions are unchanged; the active exact line-exception set is now 25. The 14 active legacy allowlists are unchanged.
- Acceptance remains conditional on a clean Full History baseline and the 24-finding line-exception necessity verification on the updated Head.


A second independently reachable historical version of the same behavioral test contained a distinct synthetic 16-hex fixture at commit `3c54bb9e2c7e211c70dfaa1597ad7372e73186c1`, line 11, columns 1–25. It received its own exact commit/path/rule/source-line exception; the first fixture exception was not broadened.
