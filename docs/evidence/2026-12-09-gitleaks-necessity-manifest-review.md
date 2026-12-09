# Gitleaks Necessity Manifest Review — PR #619 Follow-up

Date: 2026-12-09  
Reviewed branch: `security/gitleaks-necessity-matrix-pr619-20261209`  
Exact discovery HEAD: `b27c06575cdf31b186dda91f4a29c723fc9eee0d`  
Full History Secret Scan run: `48299923495`  
Discovery job: `148289168022`  
Scanner: Gitleaks 8.30.1

## Scope and method

The committed manifest contains exactly 27 Gitleaks full-coordinate identities. Every record contains only these seven fields: `Commit`, `File`, `RuleID`, `StartLine`, `StartColumn`, `EndLine`, and `EndColumn`. No `Secret`, `Match`, `Line`, author, email, date, or commit-message data is included.

The exact-head discovery scan removed only the 27 pinned line exceptions from the 44-entry configuration and ran Gitleaks across all fetched refs. It produced 27 findings. All 27 matched the immutable validator's exact commit/path/line/rule inventory; there were no additional, missing, or duplicate source identities.

## Prior reviewed identities

Twenty-five of the 27 full-coordinate records are byte-for-byte identical to the previously reviewed 25-record manifest from PR #614 (`security/gitleaks-necessity-matrix-pr611-20261208`). The earlier review is preserved in `docs/evidence/2026-12-08-gitleaks-necessity-manifest-review.md`. This follow-up does not rewrite or reinterpret those coordinates.

## Two additional Scheduler test findings

Both additional records are pinned to immutable commit `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` and file `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js`:

| Line | Columns | Source context | Classification |
|---:|---:|---|---|
| 546 | 8–49 | Reconciliation claim assertion's `idempotencyKey` field | Deterministic test idempotency identifier |
| 567 | 7–49 | Persisted row assertion's `idempotency_key` field | Deterministic test idempotency identifier |

The exact source lines and surrounding test context were fetched from the immutable commit. Both occurrences use the same fixed crash-loop test identifier; the first is asserted in the reconciliation claim, and the second checks the persisted SQL row. They are test data, not authentication material. This is a source-level classification only; it does not claim anything about unrelated credentials or their provenance.

Each finding remains separately pinned by its own line exception. No path-wide, commit-wide, or rule-wide suppression was introduced.

## Configuration arithmetic

- 44 active allowlists.
- 15 immutable legacy entries, unchanged from trusted baseline `919b19ca3d3887352cdef06b03c668ead04fbce7`.
- 2 pinned synthetic fixture entries.
- 27 exact historical line exceptions.
- No legacy allowlist is retired.

The full-coordinate manifest is an identity oracle, not the necessity result. The exact-head matrix must still run one line-exception comparison scan and 15 single-legacy-entry-removal scans. Each legacy scan must reveal only findings satisfying every active predicate of the removed entry, and every scoped commit must be reachable from the fetched-ref census.

## Verification boundary

The discovery run's clean baseline and the 27-record coordinate match are verified. The 15 legacy-removal scans have not yet run; therefore `NECESSITY_MATRIX_PASS` is not claimed. A clean baseline is not proof that all legacy allowlists are necessary.

No allowlist is retired or widened. No `main`, Production, Staging, secret, runtime, merge, or deployment change is authorized or performed.
