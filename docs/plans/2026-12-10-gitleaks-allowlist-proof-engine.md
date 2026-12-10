# Gitleaks Allowlist Proof Engine Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the current self-referential allowlist-necessity diagnostic with an independently sourced, reproducible, adversarially tested proof pipeline for the 27 historical line exceptions and the 15 legacy allowlists.

**Architecture:** Separate adjudication evidence, Git-object verification, scanner execution, and policy evaluation into distinct trust boundaries. The evidence oracle must not import or derive its expected identities from `validate_gitleaks_allowlists.py` or `EXPECTED_LINE_EXCEPTIONS`; it verifies a separately reviewed source manifest against immutable Git objects and independently replayed Gitleaks scans. Legacy allowlist necessity is evaluated by dynamically generated counterfactual scans and a deterministic suppression-coverage/minimal-set analysis, not by a predetermined scan count.

**Tech Stack:** Python 3.11 standard library, Git plumbing/read-only object access, Gitleaks 8.30.1, Bash, GitHub Actions on Ubuntu 24.04, existing unittest conventions.

## Global Constraints

- Work only on `security/gitleaks-proof-engine-20261210`, based on PR #629 head `37dbcd4cbc4bef42067abfe4ef5d3066fc71e259`.
- Do not merge to `main`, deploy, change production bindings, rewrite Git history, or rotate credentials.
- Do not change the 44-entry `.gitleaks.toml` policy during proof-engine implementation. Any later policy change requires a separate reviewed change.
- Never print, persist, upload, or include in artifacts Gitleaks `Secret`, `Match`, `Line`, author, or commit-message fields. Raw reports remain inside an ephemeral runner directory with restrictive permissions and are deleted on exit.
- Every scan uses the pinned Gitleaks 8.30.1 binary, the complete history of its explicitly declared in-scope refs, a fixed commit snapshot, explicit configuration, and a recorded exit code. The workflow fetches main, the PR base, and the PR head/merge refs; immutable allowlist source commits are fetched into FETCH_HEAD only for git-show provenance checks and do not become refs or widen --all. Missing reports, malformed reports, timeouts, partial Git inventories, or ambiguous identities fail closed.
- The 27 historical line exceptions, 15 legacy allowlists, and two synthetic fixtures are separate proof populations. A pass in one population cannot establish necessity in another.
- CI success is evidence for the tested commit only; it is not permission to merge or deploy.
- The final decision vocabulary is `PROVEN`, `DISPROVEN`, `CONTRADICTED`, and `UNKNOWN`. Only `PROVEN` may satisfy the necessity gate. Incomplete evidence is `UNKNOWN`, never success.
- The existing 20-minute workflow timeout is the initial execution budget. If the dynamically generated scan/replay plan cannot complete inside that budget, report `UNKNOWN`; do not silently reduce coverage.

---

## 1. Audit findings and trust boundaries

Observed at PR #629 head `37dbcd4cbc4bef42067abfe4ef5d3066fc71e259`:

1. `security/validate_gitleaks_allowlists.py::verify_necessity_report` validates the supplied manifest by comparing its commit/path/line/rule keys to `EXPECTED_LINE_EXCEPTIONS`. The purported independent manifest therefore shares the policy validator's expected-data source. This is circular evidence, not an independent oracle.
2. `security/tests/test_gitleaks_necessity_identity.py` and the necessity contract test construct synthetic columns from loop indices. They test tuple handling, but do not establish that the columns came from Gitleaks or from the historical Git object.
3. `security/run_full_history_secret_scan.sh` runs the clean baseline scan and explicitly emits `NECESSITY_NOT_RUN`. It does not execute a necessity scan or legacy counterfactual matrix.
4. `build_necessity_config` removes the 27 exact line exceptions and retains 17 entries (15 legacy entries plus two fixtures). This is a configuration transformation, not proof that any removed entry was necessary.
5. The current workflow pins Gitleaks 8.30.1, checks out full history, and has a 20-minute timeout. The new design must preserve these controls and remain redacted.

### Trust-boundary separation

- **Policy under test:** `.gitleaks.toml` and the current validator. These are inputs, never the source of expected oracle identities.
- **Adjudication evidence:** a versioned, redacted manifest containing source object coordinates, source-blob digest, exact source-line digest, rule ID, and a bounded rationale/category. It must not contain secret-bearing fields.
- **Evidence oracle:** a separate module that reads the manifest and Git object database directly. It must not import the policy validator, its constants, or its config-generation functions.
- **Scanner:** the pinned Gitleaks binary, invoked in separate processes with explicit temporary configurations. Every process result and report is tied to a scan-plan record.
- **Evaluator:** compares full-coordinate findings, verifies source provenance, builds the allowlist-to-finding suppression graph, and calculates minimal sufficient allowlist sets.
- **Release gate:** emits a machine-readable decision and a concise redacted summary. No missing or conflicting evidence can become `PROVEN`.

This is implementation-level independence, not a claim of cryptographic independence from the repository owner or GitHub account. The manifest's provenance and changes remain reviewable in Git history; any claim of externally signed attestation is out of scope unless separately authorized.

## 2. Proof model

### 2.1 Historical 27-exception population

The 27 exceptions are tested with a necessity configuration that removes exactly those 27 entries and retains the other 17 entries. The expected source population comes from the adjudication manifest, not from the validator's in-code exception dictionary.

Each manifest record contains exactly:
- Full commit object ID.
- Repository-relative path.
- Gitleaks rule ID.
- One-based source line number.
- Git blob object ID and SHA-256 digest of the blob bytes.
- SHA-256 digest of the exact source line bytes (including a documented newline convention).
- Finding category and concise non-secret rationale.
- Evidence schema version.

The oracle must:
1. Validate manifest schema, uniqueness, path safety, object-ID format, and exact field set.
2. Resolve each commit/path through Git plumbing and verify the referenced blob ID and blob digest.
3. Verify the source line exists and its digest matches; do not emit source-line contents.
4. Run the 27-exception-removed full-history scan and validate every seven-field finding identity.
5. Independently replay each distinct manifest commit using a separate Gitleaks process and the same explicitly generated necessity configuration. Compare the union of replay identities with the full-history necessity report.
6. Require the report identities to map one-to-one to the manifest's commit/path/rule/line records; derive and compare columns from actual scanner reports, never fabricated test values.
7. Reject missing, extra, duplicate, malformed, out-of-range, or non-reproducible findings. Any mismatch is `CONTRADICTED` or `UNKNOWN` according to whether valid contradictory evidence exists or evidence is incomplete.

The manifest does not store `Secret`, `Match`, or `Line`. The oracle must not depend on `EXPECTED_LINE_EXCEPTIONS` even for a count check; expected population size comes from the validated manifest and the separately recorded adjudication-set digest.

### 2.2 Fifteen legacy allowlists

Do not assume a fixed 16-scan or 17-scan matrix. Generate the counterfactual plan from the immutable trusted baseline configuration and verify the observed population before scanning.

Let (N) be the number of legacy entries extracted from the trusted baseline after excluding the two synthetic fixtures. At this revision, the integrity validator expects (N=15), but the planner must derive the actual entries and fail closed if the trusted baseline no longer matches the reviewed policy.

Generate:
- **C0 (legacy-free control):** preserve the 27 historical exceptions and two fixtures; remove all (N) legacy entries.
- **Ci (isolated effect):** C0 plus exactly legacy entry (i), for each of the (N) entries.
- **Cfull (production-policy control):** the exact current 44-entry configuration scanned over the immutable commit roots in the reviewed `scan_refs` snapshot; its report must be clean. This is intentionally a separate scan from the preceding baseline gate: that gate uses --all over the workflow's explicitly fetched in-scope refs (main, PR base, PR head/merge), whereas Cfull must be evaluated over the frozen, manifest-pinned roots. Pinned allowlist source commits are fetched only into FETCH_HEAD for provenance validation and are not part of the --all ref set. Do not reuse the --all report as Cfull evidence unless the exact root set and policy digest are independently proven identical.

For each finding identity, compare C0 with each Ci. The difference identifies findings suppressed by that single allowlist. Construct a bipartite graph of legacy entries and findings. Validate that the union of the isolated suppression sets accounts for every finding exposed by C0 and that Cfull suppresses exactly that union without unexpected differences.

Compute all inclusion-minimal allowlist subsets that cover the exposed finding set. Classify each entry:
- `NECESSARY`: present in every minimal sufficient subset.
- `INTERCHANGEABLE`: present in some but not all minimal sufficient subsets.
- `REDUNDANT`: absent from every minimal sufficient subset.
- `INEFFECTIVE`: suppresses no finding in the isolated scan.
- `UNKNOWN`: the scan/evaluation evidence is incomplete or semantics cannot be established.

**Decision aggregation (legacy population):** `PROVEN` iff every legacy entry is `NECESSARY` and C0/Ci/Cfull identities reconcile exactly. `DISPROVEN` if any legacy entry is `REDUNDANT`, `INEFFECTIVE`, or `INTERCHANGEABLE`. `CONTRADICTED` if the evidence is internally inconsistent (including unexpected findings or uncovered C0 identities). `UNKNOWN` if any required scan or identity evidence is incomplete or invalid. `INEFFECTIVE` takes precedence over `REDUNDANT`, because an entry that suppresses no finding is classified as `INEFFECTIVE`. Every outcome except `PROVEN` fails the CI enforcement gate; a `DISPROVEN` result requires a separate reviewed policy migration, not a silent allowlist edit.

A finding suppressed by multiple entries is an interaction, not proof that each entry is individually necessary. The minimal-set analysis must expose this overlap instead of granting all overlapping entries a necessity pass. The evaluator may enumerate subsets in memory (at most the 15-entry reviewed baseline population); it must not launch an unbounded scan per subset. If the scan budget is exceeded or the suppression graph cannot be reconciled, the result is `UNKNOWN`.

### 2.3 Two synthetic fixtures

Keep the two fixture allowlists outside the legacy necessity classification. Preserve existing exact-source-line tests and add explicit positive and negative scanner tests proving:
- The intended synthetic fixture is suppressed only at its pinned commit/path/value.
- A changed commit, path, value, or unrelated line is not suppressed.
- The fixture cannot satisfy a legacy entry's necessity claim.
- Fixture findings never enter the 27-record historical manifest.

## 2.4 Ref-scope and historical source-object availability

The full-history workflow must not fetch every remote branch and then treat every fetched branch as part of the baseline scan. That made unrelated stale branches capable of changing the baseline result without changing the PR's integration boundary.

The checkout contract is:
- Fetch complete history for main, the current PR base, and the current PR head/merge refs only.
- Read every pinned commit listed in .gitleaks.toml and fetch those commit objects by SHA into FETCH_HEAD for immutable source-line verification.
- Do not create refs for the pinned source commits. They must be available to git show, but they must not expand the refs consumed by gitleaks git --log-opts=--all.
- On scheduled or main-push runs, fetch complete history for main only.
- Fail closed if a required pinned source commit cannot be fetched or verified.

This preserves the distinction between the C0 baseline over relevant fetched refs and Cfull over the frozen manifest roots. It also keeps the 44-entry policy and the 27-entry necessity population unchanged.

## 3. Proposed file responsibilities

Observed paths:
- `security/validate_gitleaks_allowlists.py`
- `security/run_full_history_secret_scan.sh`
- `security/tests/test_gitleaks_necessity_identity.py`
- `security/tests/test_full_history_scan_orchestration.py`
- `security/tests/test_gitleaks_allowlist_integrity.py`
- `.github/workflows/secret-history-scan.yml`

Proposed new paths:
- Create `security/evidence/gitleaks-historical-findings.v1.json`: redacted adjudication manifest with Git object and source-line digests.
- Create `security/gitleaks_evidence_oracle.py`: independent manifest/Git-object/report/replay verifier; no import from the policy validator.
- Create `security/gitleaks_necessity_planner.py`: temporary config builder, deterministic scan-plan generation, isolated allowlist scan orchestration, suppression graph, and minimal-cover classification.
- Create `security/tests/test_gitleaks_evidence_oracle.py`: manifest provenance, malformed input, tampering, replay, and full-coordinate adversarial tests.
- Create `security/tests/test_gitleaks_necessity_planner.py`: scan-plan determinism, configuration isolation, overlap graph, minimal-cover classification, and fail-closed budget tests.
- Modify `security/tests/test_full_history_scan_orchestration.py`: assert exact process ordering, report validation, cleanup, and nonzero/timeout behavior.
- Modify `security/run_full_history_secret_scan.sh`: invoke the proof pipeline only after a clean baseline; keep all reports and generated configs in the existing mode-0700 temporary workspace.
- Modify `.github/workflows/secret-history-scan.yml`: run focused proof tests and the proof pipeline under the existing pinned scanner and timeout.

No new third-party Python dependency is required.

## 4. Implementation tasks

### Task 0: Canonical Finding path validation — completed

**Files:**
- Modify: `security/validate_gitleaks_allowlists.py::canonical_finding_identity`
- Test: `security/tests/test_gitleaks_necessity_identity.py`

- [x] Add a behavioral test for traversal segments, empty path segments, dot segments, drive-qualified paths, backslashes, control characters, and NUL.
- [x] Observe RED: the focused test failed on all eight hostile path cases because the prior validator accepted them; the previous NUL check matched the literal four-character sequence ` ` rather than an actual NUL.
- [x] Implement canonical repository-relative path validation: reject absolute paths, backslashes, drive prefixes, control characters, NUL, and empty/`.`/`..` path segments.
- [x] Observe GREEN: focused path test passed (1/1); identity plus allowlist-integrity suites passed (28/28); orchestration suite passed (10/10) when run with a temporary `python3` shim for the Windows host.
- [x] Commit: `37a5a85a986ef7896b5f4e1d0e41bda4a25e6451` — `fix: reject noncanonical finding paths`.

### Task 1: Independent historical adjudication manifest and Git-object oracle

### Task 1: Independent historical adjudication manifest and Git-object oracle

**Files:**
- Create: `security/evidence/gitleaks-historical-findings.v1.json`
- Create: `security/gitleaks_evidence_oracle.py`
- Create: `security/tests/test_gitleaks_evidence_oracle.py`

**Interfaces:**
- Consumes: Git object database; versioned redacted manifest; redacted Gitleaks JSON reports.
- Produces: validated source records and a deterministic set of seven-field finding identities, plus redacted diagnostics.
- The oracle must not import `validate_gitleaks_allowlists` or read `EXPECTED_LINE_EXCEPTIONS`.

- [ ] **Step 1: Add focused failing tests**

Test valid source-object provenance; wrong blob ID; changed source-line digest; nonexistent commit/path; path traversal; duplicate manifest record; extra/missing field; invalid rule/line; malformed JSON; malformed coordinates; duplicate finding; unexpected finding; missing finding; forged column; replay mismatch; and secret-bearing keys in the manifest.

- [ ] **Step 2: Verify the relevant failure**

Run: `python3 -m unittest security.tests.test_gitleaks_evidence_oracle -v`

Expected: tests fail because the oracle and evidence schema do not yet exist.

- [ ] **Step 3: Implement the minimum behavior**

Implement read-only Git object access using argument arrays (never shell interpolation). Validate blob and line digests without printing source bytes. Parse only the seven canonical identity fields from scanner reports. Reject secret-bearing manifest keys and never serialize raw scanner records. Build the expected finding set from independent per-commit replay results and compare it with the full-history report.

- [ ] **Step 4: Verify the focused pass**

Run: `python3 -m unittest security.tests.test_gitleaks_evidence_oracle -v`

Expected: all oracle tests pass; the oracle module imports no policy-validator symbols.

- [ ] **Step 5: Run the affected integration check**

Run: `python3 -m unittest security.tests.test_gitleaks_necessity_identity security.tests.test_gitleaks_evidence_oracle -v`

Expected: existing identity contracts and new source-provenance checks pass without changing the 44-entry config.

- [ ] **Step 6: Commit the passing deliverable**

```bash
git add security/evidence/gitleaks-historical-findings.v1.json security/gitleaks_evidence_oracle.py security/tests/test_gitleaks_evidence_oracle.py
git commit -m "feat: add independent gitleaks evidence oracle"
```

### Task 2: Dynamic legacy counterfactual planner and minimal-cover evaluator

**Files:**
- Create: `security/gitleaks_necessity_planner.py`
- Create: `security/tests/test_gitleaks_necessity_planner.py`

**Interfaces:**
- Consumes: parsed trusted baseline/current Gitleaks configurations and redacted finding identity sets from C0, Ci, and Cfull.
- Produces: deterministic scan-plan records, suppression graph, minimal sufficient subsets, per-entry classifications, and `PROVEN`/`DISPROVEN`/`CONTRADICTED`/`UNKNOWN` result.
- Must not mutate the source `.gitleaks.toml`.

- [ ] **Step 1: Add focused failing tests**

Cover N derived from baseline; two fixtures excluded; duplicate/missing legacy descriptions; config mutation isolation; deterministic C0/Ci/Cfull generation; one unique suppressor; two interchangeable suppressors; redundant entry; ineffective entry; uncovered finding; unexpected full-policy finding; malformed identity; and scan-budget exhaustion.

- [ ] **Step 2: Verify the relevant failure**

Run: `python3 -m unittest security.tests.test_gitleaks_necessity_planner -v`

Expected: tests fail because the planner and evaluator do not yet exist.

- [ ] **Step 3: Implement the minimum behavior**

Generate C0, each Ci, and Cfull in memory and serialize only to private temporary files. Use finding-set differences to build the suppression graph. Enumerate inclusion-minimal covers deterministically over the reviewed legacy-entry population. Never classify an overlapping entry as individually necessary unless it appears in every minimal sufficient set. Return UNKNOWN on incomplete scan evidence, planner ambiguity, or budget exhaustion.

- [ ] **Step 4: Verify the focused pass**

Run: `python3 -m unittest security.tests.test_gitleaks_necessity_planner -v`

Expected: all planner and classification tests pass with deterministic outputs.

- [ ] **Step 5: Run the affected integration check**

Run: `python3 -m unittest security.tests.test_gitleaks_allowlist_integrity security.tests.test_gitleaks_necessity_identity security.tests.test_gitleaks_necessity_planner -v`

Expected: the existing 44-entry and 27-exception integrity contracts remain unchanged; planner tests pass.

- [ ] **Step 6: Commit the passing deliverable**

```bash
git add security/gitleaks_necessity_planner.py security/tests/test_gitleaks_necessity_planner.py
git commit -m "feat: model allowlist necessity counterfactuals"
```

### Task 3: Fail-closed scan orchestration and adversarial integration

**Files:**
- Modify: `security/run_full_history_secret_scan.sh`
- Modify: `security/run_gitleaks_necessity_proof.py`
- Modify: `security/tests/test_full_history_scan_orchestration.py`
- Modify: `security/tests/test_gitleaks_necessity_runner.py`

**Interfaces:**
- Consumes: clean baseline report, temporary scan configs, scan-plan records, Gitleaks process results, independent oracle manifest.
- Produces: redacted evidence bundle and one explicit necessity decision.
- The clean-baseline report remains in the shell-owned ephemeral workspace; counterfactual configs/reports live in a Runner-created private TemporaryDirectory, and both are removed on exit. The proof runner accepts no caller-controlled workspace path.

- [ ] **Step 1: Add focused failing tests**

Test process order; exact C0/Ci/Cfull invocation count derived from N; distinct per-commit replay invocations; nonzero scanner exit; timeout; missing/empty/invalid report; partial report; malformed finding; mismatched manifest; duplicate identity; output redaction; temporary-file permissions; cleanup after success and every failure; and baseline failure preventing all downstream scans.

- [ ] **Step 2: Verify the relevant failure**

Run: `python3 -m unittest security.tests.test_full_history_scan_orchestration -v`

Expected: tests fail because the current script stops after the clean baseline and emits `NECESSITY_NOT_RUN`.

- [ ] **Step 3: Implement the minimum behavior**

Keep the current baseline scan as the first gate. On clean baseline only, generate the necessity configuration, run the 27-exception-removed scan, invoke the independent oracle, then run C0, each Ci, and Cfull. Preserve scanner exit codes and distinguish scanner failure from findings. Emit only counts, identity digests, classifications, and decision state. A partial matrix, timeout, malformed output, or cleanup failure cannot yield PROVEN. The proof runner requires a caller-supplied Gitleaks binary located in a mode-restricted private directory, reads policy only from the fixed checked-out `.gitleaks.toml` path whose digest is checked against the manifest, and creates its own mode-0700 TemporaryDirectory; no CLI-controlled workspace path is accepted.

- [ ] **Step 4: Verify the focused pass**

Run: `python3 -m unittest security.tests.test_full_history_scan_orchestration -v`

Expected: orchestration tests pass; all fake scanner sentinels prove secret-bearing fields are absent from stdout/stderr.

- [ ] **Step 5: Run the affected integration check**

Run: `python3 -m unittest discover -s security/tests -v`

Expected: all security tests pass on Ubuntu 24.04 with Bash and Git available.

- [ ] **Step 6: Commit the passing deliverable**

```bash
git add security/run_full_history_secret_scan.sh security/tests/test_full_history_scan_orchestration.py
git commit -m "feat: execute fail-closed gitleaks necessity proofs"
```

### Task 4: CI gate, evidence contract, and hostile verification

**Files:**
- Modify: `.github/workflows/secret-history-scan.yml`
- Modify: `security/tests/test_gitleaks_allowlist_integrity.py` for workflow-contract assertions.
- Modify: `security/tests/test_full_history_scan_orchestration.py` only if a workflow contract assertion requires an additional orchestration-specific check.

**Interfaces:**
- Consumes: the complete proof pipeline and its redacted decision summary.
- Produces: a CI result tied to the exact commit SHA; no merge/deploy action.

- [ ] **Step 1: Add failing workflow-contract tests**

Assert full-history checkout, pinned action SHAs, Gitleaks 8.30.1, Python 3.11, 20-minute timeout, read-only permissions, no artifact upload, and execution of the oracle/planner tests and proof pipeline. Assert no unpinned action references or secret-bearing output channels.

- [ ] **Step 2: Verify the relevant failure**

Run: `python3 -m unittest security.tests.test_gitleaks_allowlist_integrity -v`

Expected: new workflow contract assertions fail until the proof steps are wired into CI.

- [ ] **Step 3: Implement the minimum behavior**

Add focused test steps and the proof pipeline to the existing full-history workflow. Keep `contents: read`, `persist-credentials: false`, the pinned Gitleaks binary, the current 20-minute job timeout, and no artifact upload. After the pinned scanner action, copy the binary into a freshly created mode-0700 directory under `RUNNER_TEMP` and export only that path through `GITHUB_ENV`. Run the full-history and merge-resolution scans before any repository-controlled tests. Mark the scan steps `continue-on-error` so diagnostic tests still execute, then use an `if: always()` enforcement step to require both recorded outcomes to be successful. The workflow must fail unless every legacy entry is NECESSARY and the proof decision is PROVEN; UNKNOWN, DISPROVEN, and CONTRADICTED are nonzero gate outcomes.

- [ ] **Step 4: Verify the focused pass**

Run: `python3 -m unittest security.tests.test_gitleaks_allowlist_integrity -v`

Expected: workflow contract tests pass.

- [ ] **Step 5: Run the affected integration check**

Run: `python3 -m unittest discover -s security/tests -v`, then run the workflow on the feature branch.

Expected: all focused and integration tests pass; CI output is redacted; the proof summary is bound to the exact head SHA. If the 20-minute budget is insufficient, record UNKNOWN and split optimization into a separate reviewed change rather than weakening coverage.

- [ ] **Step 6: Commit the passing deliverable**

```bash
git add .github/workflows/secret-history-scan.yml security/tests/test_gitleaks_allowlist_integrity.py
git commit -m "ci: gate history scans on allowlist proof"
```

## 5. Hostile review checklist

- [ ] Oracle does not import the validator, read its constants, or trust its generated config as expected evidence.
- [ ] Manifest source records are verified against immutable Git commit/tree/blob objects and line digests.
- [ ] Actual Gitleaks coordinates are used; no test manufactures columns from an index.
- [ ] Separate per-commit replay reproduces the full-history necessity identities.
- [ ] All scanner processes use fixed arguments, fixed version, complete history, explicit config, and bounded time.
- [ ] Every legacy allowlist is tested in isolation; overlaps and interchangeable entries are visible in minimal-cover results.
- [ ] C0, every Ci, and Cfull reconcile exactly; no unexplained finding is ignored.
- [ ] Two synthetic fixtures remain outside the legacy and historical proof populations.
- [ ] Missing, extra, duplicate, malformed, forged, partial, timed-out, or unreproducible evidence cannot pass.
- [ ] Secret-bearing report fields never appear in logs, artifacts, PR comments, or committed files.
- [ ] Source configuration remains unchanged; no merge, deployment, history rewrite, or credential rotation occurs.

## 6. Unresolved engineering decision seams

- The initial 20-minute CI budget may be insufficient for per-commit replay. The required behavior is already fixed: budget exhaustion yields UNKNOWN. Any increase to the timeout or introduction of caching requires separate measured evidence and review.
- Gitleaks' exact allowlist evaluation semantics must be confirmed by isolated scanner tests before minimal-cover classifications are accepted. If isolated scans do not compose as a simple union, the planner must report UNKNOWN and the evaluator must be revised; it must not assume OR semantics.
- The manifest's adjudication rationales are evidence annotations, not proof by themselves. The proof depends on Git-object provenance, independent scanner replay, exact identity comparison, and hostile tests.
