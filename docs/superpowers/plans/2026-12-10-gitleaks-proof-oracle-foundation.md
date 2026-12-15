# Gitleaks Proof Oracle Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the independently testable foundation for Gitleaks allowlist evidence: semantic policy identities, strict redacted manifest validation, and Git-object provenance checks.

**Architecture:** Add two focused Python modules that do not import the current production allowlist validator. The policy-identity module parses already-decoded TOML mappings and derives content-addressed IDs from normalized semantic predicates. The evidence-oracle module validates a redacted manifest against Git objects and compares exact seven-field finding identities without storing or printing secret-bearing fields.

**Tech Stack:** Python 3.11 standard library (`tomllib`, `hashlib`, `json`, `subprocess`, `pathlib`, `unittest`); Git CLI; Gitleaks 8.30.1 for later integration characterization.

**Spec:** `docs/security/GITLEAKS_ALLOWLIST_PROOF_ARCHITECTURE_2026-12-10.md` and `docs/security/GITLEAKS_ALLOWLIST_FROZEN_INVENTORY_2026-12-10.md`.

## Global Constraints

- Base all implementation on PR #629 head `37dbcd4cbc4bef42067abfe4ef5d3066fc71e259`; work remains on `security/gitleaks-proof-oracle-design-20261210`.
- Current configuration inventory is 44 entries: 15 residual historical entries, 2 synthetic HMAC fixtures, and 27 historical line exceptions.
- Gitleaks semantics are pinned to `8.30.1`; `secret` is the default-target alias, `line` targets the current line, `AND` combines all populated predicates, and regex arrays are alternatives.
- The oracle must not import `EXPECTED_LINE_EXCEPTIONS`, `build_necessity_config`, `verify_necessity_report`, or any helper from `security/validate_gitleaks_allowlists.py`.
- Do not persist, log, or emit `Secret`, `Match`, raw `Line`, author, commit message, or any secret-bearing field.
- Do not edit the checked-in `.gitleaks.toml`, rewrite history, rotate secrets, introduce broad suppressions, merge to `main`, add Production bindings, or deploy.
- Any missing, malformed, duplicated, extra, unreachable, ambiguous, or non-reproducible evidence fails closed; it must never become PASS.

## Review Focus

1. **TOML semantic drift:** unknown allowlist fields or a newly added semantic field must cause policy-ID generation to fail rather than be silently omitted.
2. **Canonicalization ambiguity:** description changes and array ordering must not change semantic IDs; predicate changes, scanner semantics changes, or duplicate entries must not be hidden.
3. **Git object ambiguity:** a valid-looking but unreachable commit, missing path, symlink/path traversal, or blob mismatch must be rejected.
4. **Coordinate ambiguity:** Gitleaks columns are byte-offset based; StartColumn is one-based and EndColumn is the inclusive final byte for a single-line match. Unsupported Unicode or line-ending cases must fail closed.
5. **Evidence leakage and false confidence:** scanner failures, redacted reports, malformed JSON, and fabricated coordinates must not produce PASS or leak report fields.

---

## File Structure

- Create: `security/gitleaks_policy_identity.py` — strict canonicalization and content-derived allowlist IDs.
- Test: `security/tests/test_gitleaks_policy_identity.py` — semantic identity contract and current-config uniqueness.
- Create: `security/gitleaks_evidence_oracle.py` — strict manifest schema, Git-object provenance, identity multiset comparison, safe diagnostics.
- Test: `security/tests/test_gitleaks_evidence_oracle.py` — manifest validation, Git provenance, identity mismatch, and redaction behavior.
- Modify: `docs/security/GITLEAKS_ALLOWLIST_FROZEN_INVENTORY_2026-12-10.md` — record final canonical IDs and evidence schema only after tests validate them.
- Modify: `.github/workflows/gitleaks-allowlist-integrity.yml` — only after the standalone oracle is tested and its invocation contract is stable.

## Task 1: Canonical Allowlist Policy Identity

**Files:**
- Create: `security/gitleaks_policy_identity.py`
- Test: `security/tests/test_gitleaks_policy_identity.py`

**Interface:**
- `canonical_policy_record(entry: Mapping[str, object], *, gitleaks_version: str = "8.30.1") -> dict[str, object]`
- `allowlist_policy_id(entry: Mapping[str, object], *, gitleaks_version: str = "8.30.1") -> str`
- ID format: `al-v1-<64 lowercase hex SHA-256>`.
- Canonical fields: `schema_version`, `gitleaks_version`, `condition`, `target_rules`, `commits`, `paths`, `regex_target`, `regexes`, `stop_words`.
- Exclude mutable `description`; normalize `AND` / `&&`, `OR` / `||`, and `secret` / empty-default aliases; sort set-like arrays while preserving duplicates; reject unknown fields and invalid types.

- [ ] **Step 1: Write the failing tests**
  - `test_policy_id_is_independent_of_description`: changing only description leaves the ID unchanged.
  - `test_policy_id_is_independent_of_set_order`: reordering commits, paths, target rules, regexes, or stop words leaves the ID unchanged.
  - `test_policy_id_changes_when_any_semantic_predicate_changes`: changing rule, commit, path, regex target, condition, regex, stop word, or Gitleaks version changes the ID.
  - `test_secret_alias_and_empty_target_have_same_semantic_identity`: `secret` and empty target normalize identically.
  - `test_unknown_fields_and_malformed_arrays_are_rejected`: schema drift cannot be silently ignored.
  - `test_current_config_has_44_unique_policy_ids`: parse `.gitleaks.toml` with `tomllib`; require exactly 44 entries and 44 unique IDs.

- [ ] **Step 2: Run focused tests to verify RED**

Run: `python -m unittest security.tests.test_gitleaks_policy_identity -v`

Expected: import/attribute failures for the missing policy identity module or functions. A syntax/setup error is not an acceptable RED result.

- [ ] **Step 3: Implement the minimum canonicalization module**

Use `tomllib` only at the configuration-reading boundary; canonicalize the already parsed mapping. Use canonical JSON with deterministic key order and SHA-256. Do not import the existing validator.

- [ ] **Step 4: Run focused tests to verify GREEN**

Run: `python -m unittest security.tests.test_gitleaks_policy_identity -v`

Expected: all six policy identity behaviors pass.

- [ ] **Step 5: Run the existing security tests**

Run: `python -m unittest discover -s security/tests -v`

Expected: existing integrity and orchestration tests remain green; report any unrelated platform-specific failure separately.

- [ ] **Step 6: Commit the isolated task**

Commit message: `feat(security): add canonical Gitleaks policy identities`.

## Task 2: Strict Historical Evidence Manifest and Git Oracle

**Files:**
- Create: `security/gitleaks_evidence_oracle.py`
- Test: `security/tests/test_gitleaks_evidence_oracle.py`

**Interface:**
- `load_manifest(path: Path) -> list[FindingEvidence]`
- `validate_manifest(records: object, *, repository_root: Path) -> OracleResult`
- `compare_findings(expected: Sequence[FindingEvidence], observed: object) -> OracleResult`
- `FindingEvidence` contains schema version, opaque finding ID, full seven-field identity, Git blob object ID, exact line SHA-256, scanner version, rule-config SHA-256, classification, rationale, evidence references, and adjudication status.
- The seven-field identity is `Commit`, `File`, `RuleID`, `StartLine`, `StartColumn`, `EndLine`, `EndColumn`.

- [ ] **Step 1: Write the failing manifest-schema tests**
  - Reject missing or unknown fields, wrong scalar types, booleans in numeric fields, invalid SHA lengths, invalid paths, out-of-range coordinates, and duplicate identities.
  - Accept a hand-authored valid synthetic manifest with known literal digests.
  - Prove descriptions and secret-bearing keys are not accepted as identity fields.

- [ ] **Step 2: Run focused tests to verify RED**

Run: `python -m unittest security.tests.test_gitleaks_evidence_oracle -v`

Expected: missing module/functions cause the intended failure.

- [ ] **Step 3: Implement strict schema validation**

Use explicit dataclasses or typed immutable records. Reject unknown keys. Do not include source-line text or scanner secret fields in the manifest model.

- [ ] **Step 4: Write Git-object provenance tests using a temporary repository**

Create a real temporary Git repository in the test, commit a known UTF-8 fixture, and derive literal expected commit/blob IDs and line digests independently in the test fixture. Verify that the oracle resolves `<commit>:<path>`, reads blob bytes, checks the blob object ID, and validates the documented line digest convention.

- [ ] **Step 5: Run focused tests to verify RED for provenance defects, then implement the minimum Git verifier**

Use `git rev-parse` and `git cat-file` with argument arrays (never shell interpolation). Validate that the commit is reachable from the declared scan boundary and that the path resolves to the expected blob. Compute the line digest from raw blob bytes, including the exact line terminator. Do not print file contents.

- [ ] **Step 6: Write and run identity multiset tests**

Cover exact match, missing finding, unexpected finding, duplicate, each changed coordinate, malformed report, and report truncation. Compare Counters/multisets so duplicates cannot disappear.

- [ ] **Step 7: Verify redaction and fail-closed behavior**

Feed sentinel values in `Secret`, `Match`, `Line`, author, and message fields. Assert none appear in stdout, stderr, or serialized evidence. Operational errors and partial scans must return UNKNOWN/CONTRADICTED, never PROVEN.

- [ ] **Step 8: Run focused and complete security tests**

Run:
- `python -m unittest security.tests.test_gitleaks_evidence_oracle -v`
- `python -m unittest discover -s security/tests -v`

- [ ] **Step 9: Commit the isolated task**

Commit message: `feat(security): add independent Gitleaks evidence oracle`.

## Task 3: Pinned Scanner Characterization (separate gate)

**Files:**
- Create or modify: `security/tests/test_gitleaks_coordinate_semantics.py`
- Modify only if required: `security/run_full_history_secret_scan.sh`

- [ ] **Step 1: Add controlled integration tests using the pinned Gitleaks 8.30.1 binary**
  - Verify `secret`, `line`, and `match` target behavior.
  - Verify AND semantics across commit/path/regex.
  - Verify regex-list alternatives.
  - Verify actual StartColumn/EndColumn against ASCII and multibyte UTF-8 fixtures.
  - Verify report redaction while retaining safe coordinates.
- [ ] **Step 2: Run tests against the pinned binary and record exact output/status**
- [ ] **Step 3: Fix only observed mismatches, using TDD**
- [ ] **Step 4: Run the full history and merge-resolution scan workflows without claiming necessity**
- [ ] **Step 5: Commit scanner characterization separately**

Commit message: `test(security): characterize pinned Gitleaks finding coordinates`.

## Task 4: Inventory Reconciliation and CI Gate (after Tasks 1–3)

- [ ] Generate all 44 canonical IDs from the tested module and replace provisional RES/HIST labels with content-derived IDs while preserving human-readable row labels.
- [ ] Confirm 44 unique IDs and reconcile 27 historical entries to their one-to-one policy records.
- [ ] Build the per-allowlist experiment planner from actual predicate semantics and overlap groups.
- [ ] Only after the oracle and scanner tests pass, add the new command to the security workflow with explicit timeout, pinned binary, temporary workspace, and redacted outputs.
- [ ] Add hostile negative tests for forged manifests, missing blobs, changed policy digest, unexpected scanner findings, and incomplete scan coverage.
- [ ] Keep all unresolved claims UNKNOWN; no aggregate PASS until every required claim is PROVEN.

## Verification and Handoff

- Each behavior must be observed failing before implementation and passing after implementation.
- No test may compute its expected value through the production helper being tested.
- Run the full security test suite and inspect workflow logs for redaction.
- Re-fetch the final PR diff and confirm only intended files changed.
- Keep PR #633 Draft and based on PR #629's branch; no merge to `main` or deployment.
