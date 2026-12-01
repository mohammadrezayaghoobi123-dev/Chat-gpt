# Unicode 18.0.0 R1-U7-F — Historical Secret Findings and Provenance

**Audit date:** 2026-12-01  
**Scope branch:** `remediation/r1-u7-c-source-lock-tests`  
**Attested source commit:** `dc84fe1b66621e90e91359d0a9cdb6ed88a1f657`  
**Disposition:** Isolated test branch only. No merge, deployment, production mutation, or laptop operation.

## 1. Executive result

| Control | Result |
|---|---|
| Historical Gitleaks findings individually reconciled | `13 / 13` |
| Exact historical allowlist entries added | `13` |
| Full-history Gitleaks scan | `SUPPORTED — 0 unmatched findings` |
| Source-lock + workflow contract + allowlist + attestation contract tests | `27 / 27 PASS` |
| Manifest source-lock preflight | `SUPPORTED` |
| Sigstore SLSA provenance attestation created | `SUPPORTED` |
| Attestation identity and provenance verification | `SUPPORTED` |
| Out-of-repository trust anchor against a malicious repository writer | `PARTIAL` |
| Merge / Production authorization | `NOT GRANTED` |

The Full History Gitleaks scan at run `46612059724` scanned 5,614 commits and approximately 17.18 MB. It reported no remaining findings after adding thirteen narrowly scoped historical false-positive allowlists. This is not a claim that the repository can never contain a secret; it is the observed result of this scanner, version, configuration, commit history, and run.

## 2. Reconciliation of the 13 historical findings

All thirteen findings were independently re-opened at their exact historical commit and checked against the exact path and line. No reported value is reproduced in this document.

| # | Historical file and line | Commit | Context classification |
|---:|---|---|---|
| 1 | `cloud-engineering-connector/worker.js:277` | `2729a325991c989cbab182967135aa76f864ac29` | Runtime-derived idempotency identifier; authentication key is a separate secret binding |
| 2 | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js:1904` | `0222e99d941ded0910ae4252f66b9dfb1dd39025` | Deterministic outbox regression-test fixture |
| 3 | Same test file, line 1260 | `75ca4409487e887279b45b66563c346015ce2342` | Deterministic owner-cancellation test fixture |
| 4 | Same test file, line 1402 | `04d76f8fd734eaf4053c86461e1204caf18d9c9c` | Comment-only sequential placeholder; not executed or consumed |
| 5 | Same test file, line 516 | `a5f3a65dbe8e41d09c5d23131beca4eb73342fb2` | Deterministic stale-receipt test fixture |
| 6 | Same test file, line 516 | `93214555f5aa752a670c1c7c9a6d5f7b58f41cdf` | Deterministic stale-receipt test fixture in another historical commit |
| 7 | Same test file, line 397 | `167b676479f855a92d63b2aca575b8798128c143` | Deterministic queue-delivery test fixture |
| 8 | Same test file, line 516 | `b12a3e068c8cba44039cf478f174814fc1d8f6b5` | Deterministic stale-receipt test fixture |
| 9 | Same test file, line 397 | `5a750037bc1bec098184b7890f66b407582b94d8` | Deterministic queue-delivery test fixture |
| 10 | Same test file, line 516 | `5a750037bc1bec098184b7890f66b407582b94d8` | Deterministic stale-receipt test fixture |
| 11 | `tools/9router-review/review.test.mjs:1805` | `ab525a63948822e195cc74f63c3a6b4340f705db` | Synthetic marker-key rotation unit-test fixture |
| 12 | `docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md:32` | `3082b80fbaf71685827ba63de882c3d93083b96f` | Public GitHub blob identifier for a public key inventory |
| 13 | Same document, line 70 | `3082b80fbaf71685827ba63de882c3d93083b96f` | Public OpenPGP signing-key fingerprint, not private key material |

### 2.1 Classification discipline

The thirteen values are non-credential identifiers or explicit test fixtures in their historical contexts. The runtime-derived idempotency value is built from a policy prefix, scheduled time, and task ID; the signing key is supplied through a separate secret binding. The public blob identifier and OpenPGP fingerprint are public verification metadata, not private key material.

This classification does not permit future reuse of those values as credentials. It does not establish that unrelated findings in other paths or future commits are false positives.

## 3. Gitleaks allowlist design

Thirteen additions were made to `.gitleaks.toml`. Each addition requires all of the following simultaneously:

- `targetRules = ["generic-api-key"]`
- `condition = "AND"`
- exactly one historical 40-character commit SHA
- exactly one anchored file path
- `regexTarget = "line"`
- exactly one anchored regular expression matching the complete historical line content, with only leading/trailing whitespace tolerated

No rule was disabled. No file, directory, branch, or complete commit was globally excluded. No credential was deleted or rotated as part of this false-positive reconciliation.

A regression test was added at `unicode18-audit-tests/test_gitleaks_allowlist_contract.py`. It enforces exactly thirteen entries with this description namespace, the permitted rule, AND semantics, one commit/path/line expression per entry, anchored paths, literal-only line matching, and no duplicate identity tuples.

## 4. Fresh verification evidence

### 4.1 Full-history secret scan

- Run: [46612059724](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46612059724)
- Gitleaks: `8.30.1`
- Commits scanned: `5,614`
- Data scanned: approximately `17.18 MB`
- PR/change-range scan: `no leaks found`
- Full-history scan: `no leaks found`

### 4.2 Mutation and contract regression

- Run: [46612059718](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46612059718)
- Python: GitHub runner Python 3.12
- Test result: `Ran 27 tests`, `OK`
- Manifest: `APPROVED_MANIFEST_LOCK=VERIFIED`
- Inventory: `LOCKED_FILES=9`

The suite includes source-lock mutation tests, AST workflow-bypass tests, exact Gitleaks allowlist scope checks, and attestation workflow identity/permission/pinning checks.

### 4.3 Code review

CodeTytor Python, level `expert`, reported zero issues on:
- `unicode18-audit-tests/test_gitleaks_allowlist_contract.py`
- `unicode18-audit-tests/test_attestation_workflow_contract.py`

This is an automated code-review result, not a formal proof or human approval.

## 5. Manifest attestation and external transparency evidence

The manifest was attested at source commit:

`dc84fe1b66621e90e91359d0a9cdb6ed88a1f657`

Subject:
- Path: `docs/evidence/UNICODE18_UCD_RAW_BYTE_MANIFEST_2026-11-15.json`
- Raw manifest SHA-256: `3613dfa8532b9886381912327b6ad273391161a92bfa49d3cf18a97aeab4eb51`
- Stable manifest SHA-256: `965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c`
- Locked files: `9`

Attestation generation:
- Workflow: `.github/workflows/unicode18-source-lock-attestation.yml`
- Run: [46612059781](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46612059781)
- Workflow action: `actions/attest` pinned to commit `1e69f48acb82d1966a394da916b4c1698aa569d6`
- Signing: Sigstore Public Good instance
- Predicate: `https://slsa.dev/provenance/v1`
- Repository attestation: [Attestation 74518484](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/attestations/74518484)
- Transparency log: [Rekor entry 4199971439](https://search.sigstore.dev?logIndex=4199971439)

Verification in the same workflow succeeded using GitHub CLI `2.102.0`, installed from the official release asset and checked against its published SHA-256. Verification constrained:
- repository identity,
- exact signer workflow path,
- exact source branch ref,
- exact source commit SHA,
- SLSA provenance predicate type.

The verified certificate and transparency-log timestamp make the historical attestation externally inspectable. The signed subject digest is the approved raw manifest digest shown above.

## 6. Trust-boundary analysis — what this does and does not prove

### Supported

- The specified manifest bytes were the subject of an attestation.
- The attestation signature was issued through the GitHub Actions OIDC/Sigstore path.
- The signature was recorded in the public Rekor transparency log.
- The verification command accepted the repository, workflow identity, branch ref, commit digest, and SLSA predicate constraints.
- The attested subject SHA-256 matches the approved raw Manifest SHA-256.

### Still partial

The attestation workflow is stored in the same repository and runs from the mutable test branch. A repository writer who can replace the workflow can potentially create a new attestation under the same repository/workflow identity. GitHub's attestation documentation distinguishes the non-workflow-controlled certificate/timestamp evidence from predicate contents that the workflow can control.

Therefore this is an externally witnessed provenance record for the exact subject and source commit; it is **not** a complete independent authorization root against a malicious repository writer. It must not be interpreted as proof that any future manifest from this repository is trusted.

A stronger trust boundary still requires a protected trusted builder/workflow outside the mutable branch, an independently controlled verification policy, or an equivalent separately administered signer.

## 7. GitHub protection and publication constraints

Read-only GitHub connector inspection established:

- `main` is protected at `919b19ca3d3887352cdef06b03c668ead04fbce7`.
- Active `main` ruleset ID: `26740429`.
- It requires one approving review and resolved review threads.
- `bypass_actors` is empty; current user bypass is `never`.
- The approved Unicode Manifest, `source_lock.py`, its source-lock tests, and acquisition workflow are not present on `main`.
- The repository currently has no GitHub Releases.

No ruleset or release settings were changed. No attempt was made to bypass the human review requirement.

## 8. Isolation verification

At R1-U7-F verification:
- `main`: `919b19ca3d3887352cdef06b03c668ead04fbce7`
- `integration/master-brain-unification-2026-11-15`: `a7c413f234f5b14df29e4849eb84c770cfb12463`
- Isolated branch: `remediation/r1-u7-c-source-lock-tests`
- Attested source commit: `dc84fe1b66621e90e91359d0a9cdb6ed88a1f657`

No write was made to `main` or `integration`. The Manifest, original `source_lock.py`, source-lock tests, and Generator were not modified in R1-U7-F. No merge, deployment, or production operation was performed.

## 9. Final disposition

**Historical Gitleaks findings:** `SUPPORTED AS VERIFIED FALSE POSITIVES` — thirteen exact and commit-scoped allowlists; full-history scan now clean.

**Manifest attestation:** `SUPPORTED` — signed provenance and Rekor transparency entry verified against exact signer workflow, source ref, source commit, and predicate.

**Independent trust root:** `PARTIAL` — the signer workflow remains repository-controlled and the main-branch rule still requires a human approval.

**Merge / Production:** `NOT AUTHORIZED`.
