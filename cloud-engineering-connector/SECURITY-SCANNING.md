# Free Security Scanning

## Scope

This toolchain is initially scoped to PR #603 and the `cloud-engineering-connector/` directory. Expansion to the full repository is a separate acceptance step.

## Current project boundary

The authenticated Executor Gateway and Orchestrator Ledger in this repository define the platform authority boundary for this PR. No external agent runtime is required for this release candidate, and no external runtime connection or credential is in scope. External agent runtimes, including OpenClaw, are excluded from the current Master Brain architecture, integration requirements, acceptance criteria, release blockers, and dependency chain. Semgrep and OSV remain scoped to this connector directory; Full History Gitleaks remains repository-wide.

## Tools

### Semgrep Community Edition

- Version: `1.188.0`, pinned in the workflow.
- Rule pack: `p/security-audit`, fetched from the Semgrep Registry endpoint and verified against SHA-256 `6d2f9a77b0372395072aa859ffd47f57b5851e1511da72a6c1b7ff9898ee1313`.
- Execution: local CLI in GitHub Actions; the verified YAML snapshot is scanned as a local config. No Semgrep account, API token, or payment card is required.
- Telemetry: disabled with `--metrics=off`.
- Initial mode: findings are inventoried in CI logs for baseline triage; scanner execution errors still fail the job.
- Rule-pack revision: the exact registry response bytes are pinned by SHA-256 before Semgrep runs. Any upstream content change fails closed until the digest is deliberately reviewed and updated.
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
6. Added `security/verify_gitleaks_commit_coverage.py`: the full-history scan compares Gitleaks 8.30.1's reported commit count against a Git-derived inventory across fetched refs. Both scanner and verifier use `--all --no-merges --no-renames` so rename handling is deterministic. The inventory follows the pinned scanner's fragment behavior: non-empty text deltas in retained files count; whole-file deletions, empty commits, mode-only changes, and binary files are excluded. Gitleaks' default `--max-archive-depth=0` means archive traversal is disabled; do not claim binary archive contents are scanned. Merge commits are independently covered by the merge-resolution scanner. Missing, ambiguous, zero, or mismatched counts fail closed. Exact-HEAD parity evidence is pending.
7. OSV-Scanner's SARIF upload to GitHub Code Scanning is disabled. The reusable workflow still stores its SARIF output as a short-lived Actions artifact (5-day retention); this is not a Code Scanning upload.
8. The push trigger is restricted to the PR base branch to avoid duplicate push-plus-pull-request scans on the feature branch. The pull-request trigger remains active for PR #603.
9. This file records the initial PR #603 scope only. Widening scans to the whole repository requires a separate reviewed change.
