# Historical Gitleaks Rule-Fingerprint Triage

**Disposition:** PROVEN RULE SELF-MATCH — PUBLIC DETECTOR FINGERPRINT, NOT A CREDENTIAL  
**Triage date:** 2026-12-16

## Exact finding

- Historical commit: `6cb32e784ead2c2e7604093a8490e4d2cede46c0`
- File: `security/validate_gitleaks_allowlists.py`
- Line: `458`
- Rule: `generic-api-key`
- Pinned Gitleaks source: v8.30.1 commit `83d9cd684c87d95d656c1458ef04895a7f1cbd8e`

## Reproduction

1. Retrieved the four raw-string fragments used by the historical validator to construct the pinned `generic-api-key` regular expression.
2. Concatenated those fragments as UTF-8. The result is 245 bytes.
3. Independently computed SHA-256 over those bytes:
   `7495022a38032a23021a467d3489c2092ffc4d38de187712c81413ef3cdbf7fa`.
4. Confirmed the digest equals the historical `GENERIC_API_KEY_RULE_REGEX_SHA256` constant.
5. Retrieved the `generic-api-key` rule from the pinned Gitleaks v8.30.1 source and confirmed its regex is the same concatenated expression.
6. Applied that exact pinned rule expression to historical line 458. The rule matches the line and captures the public rule-fingerprint digest as its candidate secret. The match is a detector self-match caused by storing the public regex fingerprint in a variable whose name includes `API_KEY`.

No credential-like matched material was printed, and no workflow raw logs were read.

## Exception boundary

The exception is constrained to:
- the exact full historical commit;
- the exact file path;
- the exact line expression;
- the exact `generic-api-key` rule.

No global rule disablement, path-wide suppression, or commit-range suppression is introduced. The allowlist-integrity validator and tests bind the exception to the exact historical source line.

## Decision and residual control

The finding is classified as a public rule-fingerprint self-match, not an exposed service credential. The exception is narrowly permitted because the exact source line and upstream rule were independently reproduced. Full-history secret scanning must still run on every current PR HEAD; passing a prior SHA does not establish a current-HEAD result.
