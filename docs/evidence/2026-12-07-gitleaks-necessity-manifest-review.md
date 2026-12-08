# Gitleaks Allowlist Necessity Manifest Review

Date: 2026-12-07

## Decision

The 23 full-coordinate records in `security/gitleaks-necessity-manifest.json` were reviewed against the exact historical commit, file, and source line. The manifest contains only the seven canonical identity fields emitted by Gitleaks: `Commit`, `File`, `RuleID`, `StartLine`, `StartColumn`, `EndLine`, and `EndColumn`. It contains no `Secret`, `Match`, `Line`, author, or commit-message fields.

## Discovery provenance

- Discovery was performed by Full History Secret Scan run #9739 (`47836614775`), job `146689146071`, against source HEAD `7380d061d0a8d2b41f2a8e999eb6435eeb8c127c`.
- Scanner: pinned Gitleaks 8.30.1.
- The discovery configuration was produced by removing exactly the 23 pinned line exceptions from the current configuration; the 15 trusted legacy entries and two synthetic test-fixture entries remained.
- The scan returned exactly 23 `generic-api-key` findings and no additional or duplicate source-line identities.
- On the same source HEAD, the clean baseline scan covered 7,844 commits and reported no findings.
- Each source line was fetched from the exact immutable commit. The reported start/end columns were independently checked against the byte-preserving raw line; all 23 column ranges were internally consistent.

## Source classification

| # | Historical source | Classification | Review decision |
|---:|---|---|---|
| 1 | `0222e99d` owner-command test, line 1904 | Synthetic idempotency test identifier | Non-secret test data |
| 2 | `04d76f8f` owner-command test, line 1402 | Commented API-key placeholder | Non-secret comment fixture |
| 3 | `1523614e` staging release contract test, line 147 | Staging KV namespace identifier | Public resource identifier |
| 4 | `167b6764` owner-command test, line 397 | Synthetic stale-delivery idempotency identifier | Non-secret test data |
| 5 | `2729a325` Worker, line 277 | Computed idempotency-key expression | Code identifier/expression, not a literal credential |
| 6 | `3082b80f` signing-identity reconciliation document, line 32 | Git blob SHA | Public content identifier |
| 7 | `3082b80f` signing-identity reconciliation document, line 70 | ICU trusted-key identifier | Public key identifier, not private key material |
| 8 | `3694e1ad` live revalidation document, line 112 | Backend middleware blob SHA | Public content identifier |
| 9 | `5a750037` owner-command test, line 397 | Synthetic stale-delivery idempotency identifier | Non-secret test data |
| 10 | `5a750037` owner-command test, line 516 | Attacker-rebound idempotency test value | Non-secret adversarial test data |
| 11 | `75ca4409` owner-command test, line 1260 | Synthetic cancel/publish idempotency identifier | Non-secret test data |
| 12 | `93214555` owner-command test, line 516 | Attacker-rebound deduplication test value | Non-secret adversarial test data |
| 13 | `95910c4e` Directory signer assertion, line 222 | Claim-key selector expression | Code identifier/expression, not a credential |
| 14 | `a5f3a65d` owner-command test, line 516 | Attacker-rebound deduplication test value | Non-secret adversarial test data |
| 15 | `ab525a63` 9Router review test, line 1805 | Synthetic previous-key marker | Non-secret test data |
| 16 | `b12a3e06` owner-command test, line 516 | Attacker-rebound idempotency test value | Non-secret adversarial test data |
| 17 | `b5715086` allowlist integrity test, line 259 | Allowlist fixture description | Test metadata, not a credential |
| 18 | `b5715086` allowlist integrity test, line 260 | Allowlist fixture description | Test metadata, not a credential |
| 19 | `b5715086` allowlist integrity test, line 261 | Allowlist fixture description | Test metadata, not a credential |
| 20 | `da274eb8` scheduler test, line 118 | Synthetic scheduler idempotency identifier | Non-secret test data |
| 21 | `da274eb8` scheduler test, line 160 | Synthetic scheduler fetch idempotency identifier | Non-secret test data |
| 22 | `da274eb8` scheduler test, line 181 | Synthetic forged-intake idempotency identifier | Non-secret adversarial test data |
| 23 | `e06a5cc6` staging release contract, line 192 | Staging OAuth KV namespace identifier | Public resource identifier |

## Baseline and scope controls

- The 15 legacy entries were compared structurally against the allowlist array in the immutable `TRUSTED_BASELINE_COMMIT`; each current entry must be exactly equal before the matrix is built.
- The two synthetic historical test fixtures are not part of the 15-entry legacy necessity matrix and remain unchanged during all 16 scans.
- No current allowlist uses `stopwords`. The necessity matcher fails closed if a stop-word predicate appears because stop-word evaluation is not reimplemented in this proof runner.
- Each legacy matrix variant removes exactly one of the 15 legacy entries; all other 39 entries are unchanged.
- Necessity proof is not considered PASS until the runtime performs the 23-line-exception scan plus all 15 one-entry-removal scans and validates every finding against the full-coordinate manifest and the removed entry's active predicates.

## Scope of this review

This review approves the manifest as an independently checked coordinate oracle. It does not by itself claim that all 15 legacy allowlists are necessary. That claim remains dependent on the exact-head 16-scan CI result.
