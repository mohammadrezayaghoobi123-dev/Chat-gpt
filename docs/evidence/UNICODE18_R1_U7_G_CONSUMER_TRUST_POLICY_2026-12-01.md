# Unicode 18.0.0 R1-U7-G — Consumer Attestation Trust Policy

**Audit date:** 2026-12-01  
**Scope branch:** `remediation/r1-u7-c-source-lock-tests`  
**Previous branch head:** `c7e766751ca516d0c42295010520308cd43edcdf`  
**Disposition:** Isolated branch only. No merge, deployment, production mutation, or laptop operation.

## 1. Objective

Provide a fail-closed consumer path for the exact Unicode 18.0.0 raw-byte manifest attestation. The consumer must not trust an arbitrary policy file merely because it is present in the same repository. It requires the caller to supply the policy's SHA-256 through a separate out-of-band channel.

This phase operationalizes a pinned policy. It does not claim that a file stored in this repository is independently self-authenticating.

## 2. Pinned subject and provenance identity

| Field | Exact value |
|---|---|
| Subject path | `docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json` |
| Raw manifest SHA-256 | `3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51` |
| Stable manifest SHA-256 | `965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c` |
| Repository | `mohammadrezayaghoobi123-dev/Chat-gpt` |
| Source ref | `refs/heads/remediation/r1-u7-c-source-lock-tests` |
| Source commit | `dc84fe1b66621e90e91359d0a9cdb6ed88a1f657` |
| Signer workflow | `mohammadrezayaghoobi123-dev/Chat-gpt/.github/workflows/unicode18-source-lock-attestation.yml` |
| Predicate | `https://slsa.dev/provenance/v1` |
| GitHub attestation ID | `74518484` |
| Rekor log index | `4199971439` |

## 3. Consumer policy pin

Policy file:

`docs/evidence/UNICODE18_ATTESTATION_CONSUMER_POLICY_2026-12-01.json`

**Policy SHA-256:**

`0595cce954566d7dc2d7c7339c14b51649a8421c0be2cc35b9c8c88187d6e7ae`

This digest is the consumer's out-of-band pin. The repository copy, including the copy embedded in this CI workflow, is not itself an independent trust root. A user or downstream consumer must retain this digest somewhere outside the repository and pass it to the verifier explicitly. Updating the policy requires a new digest and an intentional out-of-band policy update.

## 4. Verifier behavior

Implementation:

`unicode18-audit-tests/attestation_consumer.py`

The verifier:

1. Requires a lowercase SHA-256 policy pin from the caller; missing or stale pins fail closed.
2. Rejects duplicate JSON keys, malformed schemas, unexpected repository/ref/commit/workflow/predicate identities, and changed trust-assessment states.
3. Checks the local manifest bytes against the exact raw-manifest digest.
4. Uses a private temporary snapshot of those exact bytes for the external CLI verification and checks the source-tree artifact and policy have not changed during verification.
5. Enforces the policy's minimum GitHub CLI version and executes `gh attestation verify` using an argument vector (no shell), exact `--repo`, `--signer-workflow`, `--source-ref`, `--source-digest`, `--predicate-type`, and `--format json` constraints.
6. Requires a structured result with the exact subject path and digest, exact predicate, a certificate object, and one or more verified transparency timestamps.
7. Returns `SUPPORTED` only after all checks pass. Errors produce `BLOCKED` and a non-zero exit.

The minimum CLI version is `2.106.0`. The CI workflow installs that exact version and verifies the Debian package SHA-256 before installation:

`d76d387b8fe7619b9b7bfdf40883fa2b38f6e80cf773a3f4b1fcd5e8070ab346`

## 5. Running the verifier

From the repository root, provide the policy digest through an independent channel:

```bash
export UNICODE18_TRUST_POLICY_SHA256=0595cce954566d7dc2d7c7339c14b51649a8421c0be2cc35b9c8c88187d6e7ae
python3 unicode18-audit-tests/attestation_consumer.py --policy docs/evidence/UNICODE18_ATTESTATION_CONSUMER_POLICY_2026-12-01.json --repository-root .
```

The verifier additionally requires an authenticated GitHub CLI session or equivalent `GH_TOKEN` with read access to repository attestations. No write permission is required.

## 6. CI integration

The existing source-lock mutation workflow now:

- runs for changes to the consumer policy and all files under `unicode18-audit-tests/`;
- has only `contents: read` and `attestations: read` permissions;
- pins the GitHub CLI package version and checksum;
- executes the complete Python mutation/contract suite;
- performs an online verification of the exact already-attested manifest.

The CI copy of the policy digest is a regression pin only. Because the workflow and digest are stored in the same repository, CI success must not be presented as an independent authorization root.

## 7. Adversarial test coverage

The consumer tests include rejection cases for:

- missing external policy pin;
- stale policy digest and duplicate JSON keys;
- changed repository, source commit, signer workflow, or predicate;
- wrong artifact digest or a substituted subject digest;
- missing certificate identity or verified transparency timestamp;
- empty/malformed verification output and failed CLI verification;
- outdated GitHub CLI;
- policy or manifest changes during an in-flight verification.

The two in-flight mutation tests were observed failing before the hardening change and passing after it. The consumer tests and repository workflow contract tests are separate from the pre-existing source-lock tests.

## 8. Trust boundary and residual risk

**Supported:** the exact manifest subject and exact historical source identity are pinned; the GitHub CLI verifies the requested repository, workflow, source ref, source digest, and predicate; the returned certificate and verified timestamp are required.

**Partial:** the policy digest still requires independent custody outside this repository. A copy of the digest inside the repository or its mutable CI workflow is not an independent authorization root. The current policy therefore keeps `independent_repository_trust_root = PARTIAL`, `consumer_acceptance = REQUIRES_EXTERNAL_POLICY_PIN`, and `automatic_acceptance = false`.

The policy records the historical Rekor index as evidence metadata. The verifier currently requires a non-empty verified timestamp set from GitHub CLI; it does not yet assert that a particular timestamp object's schema contains the exact Rekor log index. That field-level binding remains `NOT_ESTABLISHED` until the live CLI output shape is captured and independently checked.

## 9. Final disposition

- Consumer policy and verifier: `IMPLEMENTED_ON_ISOLATED_BRANCH` (subject to fresh CI result).
- Unit and workflow-contract tests: `LOCAL_FOCUSED_PASS` (23/23 consumer-focused tests; full repository suite still requires CI verification).
- Live consumer verification: `PENDING_CI` at author time.
- External policy pin custody: `REQUIRES_OWNER_ACTION_OUTSIDE_REPOSITORY`.
- Independent authorization root: `PARTIAL`.
- Merge / Production: `NOT AUTHORIZED`.


## 10. Post-commit verification addendum — 2026-12-01

The initial consumer CI attempt on commit `855262af50db367d4797f3cd4a32f3e86cc1b424` correctly failed closed. All 50 tests and source-lock checks passed, and `gh attestation verify` exited successfully, but the additional subject-name comparison did not accept the returned subject representation. The first run is retained as a failed diagnostic record, not hidden or reclassified as success.

A narrow correction was committed as:

- Commit: `d7c0c0ffd2798a859f68f82b3fcda200163ace60`
- Message: `Diagnose attestation subject name normalization`
- Change: accept only the manifest repository-relative path or its exact basename as the attestation subject name, while still requiring the exact raw manifest SHA-256 and exact predicate. On mismatch, the verifier emits bounded, sanitized JSON-shape diagnostics and remains fail-closed.

Fresh GitHub Actions results for the corrected commit:

| Control | Run | Result |
|---|---:|---|
| Source-lock mutation + consumer verification | [46619850136](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46619850136) | `SUCCESS` |
| Full-history Gitleaks | [46619850052](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46619850052) | `SUCCESS` |

The successful mutation run reported:

- `Ran 52 tests`, `OK`
- `APPROVED_MANIFEST_LOCK=VERIFIED`
- `LOCKED_FILES=9`
- GitHub CLI `2.106.0` installed after the release package SHA-256 check passed
- `verified_attestations = 1`
- exact subject path: `docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json`
- exact subject SHA-256: `3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51`
- exact source commit: `dc84fe1b66621e90e91359d0a9cdb6ed88a1f657`
- `transparency_timestamp_required = true`
- final result: `CONSUMER_ATTESTATION=SUPPORTED`

Automated expert review on the final verifier, consumer unit tests, and consumer contract tests reported zero findings.

### Updated disposition

- Consumer implementation: `SUPPORTED_ON_ISOLATED_BRANCH`
- Consumer regression and source-lock suite: `SUPPORTED — 52/52`
- Live GitHub attestation verification: `SUPPORTED — 1 exact attestation`
- Full-history secret scan: `SUPPORTED — workflow success`
- External custody of policy digest: `REQUIRES_OWNER_ACTION_OUTSIDE_REPOSITORY`
- Independent repository authorization root: `PARTIAL`
- Merge / Production: `NOT AUTHORIZED`

The corrected branch head is `d7c0c0ffd2798a859f68f82b3fcda200163ace60`. At final verification, `main` remained `919b19ca3d3887352cdef06b03c668ead04fbce7` and `integration/master-brain-unification-2026-11-15` remained `a7c413f234f5b14df29e4849eb84c770cfb12463`. No merge, deployment, production mutation, or laptop operation occurred.

At the time of this addendum, the consumer required a non-empty verified timestamp set but did not yet bind the bundle to the exact Rekor log index. That residual was subsequently addressed by the R1-U7-G hardening recorded in Section 11.


## 11. Pinned Rekor transparency-entry enforcement — 2026-12-01

The remaining field-level transparency gap was closed in the consumer implementation and regression suite.

**Implementation commit:** `0daf33e9a987fcd98a486ff071e2ad99afc8cd83`  
**Commit message:** `Bind consumer verification to pinned Rekor log index`

The consumer now returns `SUPPORTED` only when all of the following hold for the same verified result entry:

1. Exact manifest subject digest and allowed subject name representation.
2. Exact predicate type, with repository, signer workflow, source ref and source commit enforced by the GitHub CLI verification command.
3. Non-empty X.509 certificate identity from the verified signature.
4. At least one cryptographically verified timestamp of type `Tlog`.
5. The attestation bundle contains `verificationMaterial.tlogEntries` with `logIndex = 4199971439`, matching the externally pinned policy value.

The parser accepts the protobuf JSON representation of the log index as either a decimal string or an integer, and rejects booleans, floats, missing entries, or any other index. A successful CLI exit alone is not sufficient.

### Adversarial validation

Fresh workflow results for implementation commit `0daf33e9a987fcd98a486ff071e2ad99afc8cd83`:

| Control | Run | Result |
|---|---:|---|
| Source-lock mutation + consumer verification | [46620521816](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46620521816) | `SUCCESS` |
| Full-history Gitleaks | [46620521725](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46620521725) | `SUCCESS` |

The successful mutation workflow reported:

- `Ran 57 tests`, `OK`
- `APPROVED_MANIFEST_LOCK=VERIFIED`
- `LOCKED_FILES=9`
- the official GitHub CLI `2.106.0` package checksum passed
- `verified_attestations = 1`
- subject SHA-256: `3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51`
- `rekor_log_index = 4199971439`
- `verified_tlog_timestamps = 1`
- final result: `CONSUMER_ATTESTATION=SUPPORTED`

The adversarial unit tests reject a substituted Rekor log index, missing transparency-log entries, and a timestamp-authority-only result. The contract test requires the consumer to inspect `tlogEntries` and the `Tlog` timestamp type. Expert review of all three updated Python files reported zero findings.

### Final R1-U7-G disposition

- Exact manifest subject: `SUPPORTED`
- Exact source commit/workflow/ref/predicate: `SUPPORTED_FOR_PINNED_COMMIT`
- Exact Rekor log index enforcement: `SUPPORTED — 4199971439`
- Verified transparency-log timestamp: `SUPPORTED — 1`
- Consumer/source-lock tests: `SUPPORTED — 57/57`
- Full-history secret scan: `SUPPORTED — run 46620521725`
- Out-of-band custody of consumer policy digest: `REQUIRES_OWNER_ACTION_OUTSIDE_REPOSITORY`
- Independent repository authorization root: `PARTIAL`
- Merge / Production: `NOT AUTHORIZED`

This stage establishes a deterministic consumer verification policy for the pinned attestation. It does not convert the mutable same-repository signer workflow into an independently administered authorization root. The policy digest must continue to be retained and supplied by the owner through a channel outside this repository.
