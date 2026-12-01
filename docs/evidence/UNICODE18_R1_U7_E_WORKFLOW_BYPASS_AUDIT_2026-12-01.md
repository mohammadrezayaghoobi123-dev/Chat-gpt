# Unicode 18.0.0 R1-U7-E Workflow Bypass Audit

**Audit date:** 2026-12-01  
**Scope branch:** `remediation/r1-u7-c-source-lock-tests`  
**Implementation baseline commit:** `f86caa886e7950b82001b39396ccb4071f8993dd`  
**Previous baseline (R1-U7-C):** `80fdf50249bcb7ee34c8aeb10bab7a6154ec75ce`  
**Disposition:** Test-branch only; no merge or deployment.

## 1. Objective

Establish a regression-controlled workflow contract that rejects source-lock bypasses before Unicode source acquisition. The guard checks the executable Python heredoc embedded in the acquisition workflow using Python AST inspection, and the live workflow executes the guard before network access.

This is a static workflow-contract control. It is not a YAML parser, a repository-external trust anchor, a digital signature, or an attestation system.

## 2. Implemented controls

- Pin the checkout action to immutable action commit `11bd71901bbe5b1630ceea73d27597364c9af683`.
- Check out the exact triggering commit through `${{ github.sha }}`; disable persisted checkout credentials.
- Keep acquisition job permissions read-only.
- Require the workflow-contract guard to inspect both the acquisition and mutation workflows before network acquisition.
- Require raw manifest bytes and the two approved digest pins to be supplied to the manifest verifier.
- Require the acquisition gate to receive the actual raw archive, direct-file mapping, and ZIP-member mapping, not substitute values.
- Require the direct-versus-ZIP inequality branch to raise on mismatch.
- Require the source-lock gate to execute at top level in the guarded acquisition path and before any `SUPPORTED` assignment.
- Require exception handling to record `BLOCKED`, identify the blocked stage, emit the failure report, and re-raise.
- Require acquisition CI to trigger when the source-lock verifier, workflow-contract verifier, manifest, or acquisition workflow changes.
- Require mutation CI to run when the acquisition workflow changes.

The workflow executes a separate pre-network contract-check step and also performs an in-script preflight before source acquisition.

## 3. Adversarial regression matrix

The workflow-contract mutation suite covers:

1. Floating checkout reference.
2. Missing manifest preflight.
3. Gate call present only in a comment.
4. Gate call nested under an unreachable branch.
5. Removed or inverted direct-versus-ZIP mismatch comparison.
6. Mismatch branch with its `raise` removed.
7. Removed acquisition gate.
8. Incorrect raw archive or file-map arguments passed to the gate.
9. `SUPPORTED` assigned before the gate.
10. Failure handler without re-raise.
11. Failure report with an uninformative source-lock stage.
12. Missing live-acquisition trigger for the source-lock module.
13. Missing live-acquisition trigger for the workflow-contract module.
14. Missing live-acquisition trigger for the manifest.
15. Mutation suite not triggered by acquisition-workflow changes.
16. Live AST guard not executed before network acquisition.

The existing eight source-lock mutation/regression tests remain in the same suite.

## 4. Fresh verification evidence

| Check | Run | Result |
|---|---:|---|
| Source-lock + workflow-contract mutation suite | [46608628844](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46608628844) | PASS — 24 tests |
| Live acquisition + source-lock verification | [46608629095](https://github.com/mohammadrezayaghoobi123-dev/Chat-gpt/actions/runs/46608629095) | PASS |
| Independent curl/unzip/cmp reproduction | Job in run 46608629095 | PASS — 9 files |
| Gitleaks change-range scan | Run 46608628866 | PASS — no findings in the new change range |
| Gitleaks full-history scan | Run 46608628866 | FAIL — 13 potential historical findings |

The successful live-acquisition job log records:
- `workflow_contract_verification=SUPPORTED`
- `source_lock_verification=SUPPORTED_FOR_ARCHIVE_AND_ALL_NINE_FILES`
- `status=SUPPORTED`
- `stable_manifest_sha256=965655de97a82e6efc751d4e5f5c577c9c484eaf798af9a90f1a0203516ac27c`

A preceding mutation run at `e367dce13ddb55b85c125e74e011ab874ab08338` exposed three missing rejection conditions: swallowed direct/ZIP mismatch, incorrect gate input binding, and an uninformative blocked-stage status. These tests were then hardened in the checker. The final run above passes all 24 tests.

## 5. Raw-byte acquisition result

Official UCD archive:

- URL: `https://www.unicode.org/Public/18.0.0/ucd/UCD.zip`
- HTTP status: `200`
- Exact byte length: `5,657,953`
- SHA-256: `7b3e555514060b92290d154f53655c5eb0fa62b16eb04c03434ff72d1a66a0d8`
- TLS certificate and hostname verification: enabled; independent curl SSL verify result: `0`

| Required file | Exact bytes | SHA-256 |
|---|---:|---|
| `ReadMe.txt` | 729 | `b0ea442f29dee90584aacd3665a6e1ce87ffc917a4d31f34e1916d2d6f7f9205` |
| `PropList.txt` | 149,040 | `f438f532e8737bb8a2702126cdf9c4af5e357c58c7acf9d9eb2fc7c1a1d955d6` |
| `DerivedCoreProperties.txt` | 1,159,889 | `09c928886a178fcafd93c29e4bd59073a058e5a100b716d425cb563ab50f68c9` |
| `DerivedAge.txt` | 142,568 | `58b04334e3a31f9612694bbc3f6bff4a302b7d424565bca9c47e30aa74f8dbac` |
| `extracted/DerivedGeneralCategory.txt` | 282,143 | `d6b151d2d40ee9b1876d26f417980f45ffae47b6055ccf7203cb31f07a030f94` |
| `UnicodeData.txt` | 2,243,593 | `0736451de439ae7baf1425136617da495e09ee5afbe6e394374db7009ea08950` |
| `CaseFolding.txt` | 88,776 | `a004797658a457bec4dc11683e39f69249ea3b595b752dbea6721c4c9f587b0d` |
| `DerivedNormalizationProps.txt` | 1,396,877 | `98ac7f67d985fe781e317f6182e885e94cabb0c314769e6dd73e48b226931ccd` |
| `NormalizationTest.txt` | 2,863,708 | `25a50d816764b04abfb4a646d3eb2b2a803284c3873d9a06757b94fe4513dde3` |

For all nine files, the live Python job reports direct bytes equal to their ZIP members. The independent shell job separately reacquired the sources and verified equality with `cmp`, matching byte lengths, and matching SHA-256 values.

For the direct text files, the publisher did not supply `Content-Length`; logs preserve that as `NOT_SUPPLIED` rather than inferring it. Exact byte lengths were measured from received raw bytes.

## 6. Independent code review

CodeTytor Python expert review reported zero findings on:
- `unicode18-audit-tests/workflow_contract.py`
- the acquisition workflow's executable Python heredoc
- `unicode18-audit-tests/test_workflow_contract.py`

This is plugin-based code review feedback, not formal verification or human approval.

## 7. Unresolved risks and counter-evidence

### Repository-local trust boundary

The checker, workflow, and digest constants are stored in the same repository. An actor capable of changing all of them may also weaken the checks. The current workflow self-audit does not defeat an attacker with unrestricted write access to the repository.

**Status:** `PARTIAL` — an out-of-band protected trust anchor, signed tag/attestation, or equivalent independent control is not established.

### Publisher and execution independence

Direct Unicode downloads and `UCD.zip` are two representations from the same publisher. The Python and shell reproductions use separate jobs and implementations, but both run under the same GitHub Actions control plane. Independent publisher corroboration and cloud-provider independence are not established.

**Status:** `NOT_ESTABLISHED`.

### Full-history secret scan

The change-range Gitleaks scan is clean, but the full-history scan fails with 13 `generic-api-key` potential findings. They appear in:
- `cloud-engineering-connector/worker.js` (line 277)
- `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` (historical lines 397, 516, 1260, 1402, 1904)
- `tools/9router-review/review.test.mjs` (line 1805)
- `docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md` (lines 32, 70)

These are detector findings, not confirmed credentials. They have not yet been individually validated as live secrets or proven false positives. Do not treat the full-history security gate as green.

**Status:** `BLOCKED / INVESTIGATION_REQUIRED`.

### Semantic and production scope

Unicode semantic/parser tests and the generator were not run. No merge, deployment, manifest change, source-lock change, or production operation was performed.

**Status:** `NOT_RUN`.

## 8. Isolation verification

At audit completion:

- `main`: `919b19ca3d3887352cdef06b03c668ead04fbce7`
- `integration/master-brain-unification-2026-11-15`: `a7c413f234f5b14df29e4849eb84c770cfb12463`
- Test branch baseline before this evidence note: `f86caa886e7950b82001b39396ccb4071f8993dd`

Changes since R1-U7-C are limited to:
- `.github/workflows/unicode18-raw-byte-acquisition.yml`
- `.github/workflows/unicode18-source-lock-tests.yml`
- `unicode18-audit-tests/workflow_contract.py`
- `unicode18-audit-tests/test_workflow_contract.py`

The approved source manifest, `source_lock.py`, original source-lock mutation tests, and generator were not modified.

## 9. Final disposition

**R1-U7-E workflow-bypass regression controls: SUPPORTED on the isolated test branch.**

**Overall source-trust posture: PARTIAL.** Repository-external trust anchoring, independent publisher evidence, and full-history secret-finding disposition remain open.

**Merge / production authorization: NOT GRANTED.**
