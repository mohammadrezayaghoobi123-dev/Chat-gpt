# Exact Redundant Gitleaks Allowlist Retirement — PR #619 Follow-up

Date: 2026-12-09
Necessity matrix source HEAD: da24576e3d25c1d3999a2b0d1fd74ad55da5fb5a
Full History Secret Scan run: 48301334376
Trusted immutable baseline: 919b19ca3d3887352cdef06b03c668ead04fbce7
Scanner: Gitleaks 8.30.1

## Decision and exact scope

Retire exactly one legacy global allowlist entry. The exact-head matrix examined 15 baseline legacy entries: 14 entries produced in-scope findings when individually removed; one produced no findings after removal. The run returned NECESSITY_MATRIX_REVIEW_REQUIRED, not PASS, until this separate retirement is applied and a new exact-head matrix completes.

Retired description: Synthetic apiKey field value used only to assert sensitive-field rejection in one historical Durable Object test; exact commit, path, rule, and literal line only.

Exact immutable-baseline object:
- Commit: 916436f86dc076916bc5588a61b92e710a6680f9
- File predicate: ^cloud-engineering-connector/cloudflare-test/orchestrator-ledger\.test\.js$
- Rule: generic-api-key
- Condition: AND
- Regex target: line
- Regex: apiKey\s*:\s*["']must-not-persist["']

The validator pins the complete object above against the trusted baseline and requires the current configuration to equal all 15 baseline legacy entries minus this one exact object. No other legacy entry, fixture, line exception, rule, path, or commit scope is changed.

## Exact historical source inspection

The immutable source was fetched at commit 916436f86dc076916bc5588a61b92e710a6680f9, path cloud-engineering-connector/cloudflare-test/orchestrator-ledger.test.js. The source at line 396 is:

~~~javascript
      apiKey: \"must-not-be-inspected-before-authentication\",
~~~

The anchored path predicate matches this exact file. The retired line regex targets the different literal must-not-persist and does not match the immutable source line at line 396. The earlier PR #611 retirement note described the literal inaccurately; this evidence uses the exact immutable source and explicitly tests the path-match / line-regex-mismatch distinction.

## Exact matrix evidence

On source HEAD da24576e3d25c1d3999a2b0d1fd74ad55da5fb5a:
- Full-history baseline: PASS, no findings.
- 27 full-coordinate line-exception identities: exact manifest match.
- 15 legacy entries examined one at a time.
- 14 entries produced in-scope findings when removed.
- This exact entry produced NO_FINDINGS_AFTER_REMOVAL.
- Reachable commit census: 8,581.
- Matrix status: NECESSITY_MATRIX_REVIEW_REQUIRED, not PASS.
- Merge-resolution scan: 205 examined, 204 eligible, zero unsupported, zero unscanned.

The retirement is limited to the exact candidate returned by that matrix. It is not an automatic deletion based on a generic no-findings result.

## Post-retirement configuration and proof obligations

After removing this one entry:
- 43 active allowlist entries total.
- 14 active legacy entries.
- 2 synthetic fixture entries.
- 27 exact historical line exceptions.
- One line-exception manifest scan plus 14 legacy-removal scans = 15 necessity scans.
- One clean baseline scan plus 15 necessity scans = 16 total full-workflow scans.

A new exact-head run must keep the baseline clean, match all 27 manifest identities exactly, prove all 14 retained legacy entries necessary, and fail closed on unreachable scopes, malformed/duplicate/out-of-scope findings, or scanner errors. No automatic retirement is permitted.

## Safety and integration boundary

Draft only. No merge to PR #624, PR #622, PR #619, or main; no deployment, secret provisioning, Staging, or Production mutation.
