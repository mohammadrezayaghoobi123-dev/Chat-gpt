# Free Security Scanning

## Scope

This toolchain is initially scoped to PR #603 and the `cloud-engineering-connector/` directory. Expansion to the full repository is a separate acceptance step.

## Tools

### Semgrep Community Edition

- Version: `1.188.0`, pinned in the workflow.
- Rule pack: `p/security-audit`.
- Execution: local CLI in GitHub Actions; no Semgrep account, API token, or payment card.
- Telemetry: disabled with `--metrics=off`.
- Initial mode: findings are inventoried in CI logs for baseline triage; scanner execution errors still fail the job.
- Rule-pack revision: `p/security-audit` is resolved from the Semgrep Registry at run time; the CLI is pinned but the rule-pack content is not. Keep this baseline non-blocking until the rule pack is pinned or vendored.
- Limitation: Community Edition is a supplemental static-analysis signal and does not provide complete cross-file/interprocedural data-flow analysis. A clean scan is not proof of security.

### OSV-Scanner

- Version: reusable workflow pinned to commit `87a33814e525266e92b7ecaa23a9743ee5a702b8` (OSV-Scanner Action v2.7.1).
- Scope: recursive dependency scan of `cloud-engineering-connector/`.
- Gate: `fail-on-vuln: true`.
- SARIF upload: disabled with `upload-sarif: false`; this avoids depending on GitHub Advanced Security code-scanning upload.
- Execution: public OSV vulnerability data; no API key, paid account, or payment card.

### Existing checks retained

- `npm audit --audit-level=moderate` for npm dependency advisories.
- Gitleaks PR-diff and full-history scanning, including fetched refs and merge-resolution diffs.
- Existing unit, Durable Object, admission-signer, syntax, and Wrangler checks.

## Execution and acceptance rules

1. Semgrep findings must be triaged; do not silently convert findings into accepted risk.
2. OSV findings are blocking until fixed or explicitly adjudicated with evidence.
3. Semgrep CE and OSV-Scanner are complementary; neither replaces hostile code review, Ledger invariants, or runtime verification.
4. DAST (for example OWASP ZAP) is deferred because this PR has no authorized staging deployment. No Production or staging deployment is implied.
5. Historical exact-HEAD evidence at `595ab7d058a8c2985ab34ac2e5dd624b5c7554f8`: Semgrep CE reported zero findings across 78 tracked files; OSV-Scanner reported no issues across 197 packages; Gitleaks reported no leaks and 7,058 commits scanned; the merge-resolution scan covered 191/191 merge entries. This historical evidence is not transferable to later HEADs.
6. Added `security/verify_gitleaks_commit_coverage.py`: the full-history scan now compares Gitleaks' reported commit count against Git's scannable non-merge commit inventory across fetched refs. The inventory includes text additions and binary diffs; empty and deletion-only commits are excluded, while merge commits remain covered by the separate merge-resolution scanner. Missing, ambiguous, zero, or mismatched counts fail closed. Exact-HEAD CI evidence for this refined parity gate is pending.
7. OSV-Scanner's SARIF upload to GitHub Code Scanning is disabled. The reusable workflow still stores its SARIF output as a short-lived Actions artifact (5-day retention); this is not a Code Scanning upload.
8. The push trigger is restricted to the PR base branch to avoid duplicate push-plus-pull-request scans on the feature branch. The pull-request trigger remains active for PR #603.
9. This file records the initial PR #603 scope only. Widening scans to the whole repository requires a separate reviewed change.
