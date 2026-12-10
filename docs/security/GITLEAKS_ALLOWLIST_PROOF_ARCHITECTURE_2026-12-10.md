# Gitleaks Allowlist Proof Architecture

**Date:** 2026-12-10  
**Status:** Design approved for implementation planning; no necessity proof is claimed.  
**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`  
**Design base:** `37dbcd4cbc4bef42067abfe4ef5d3066fc71e259` (PR #629 head)  
**Scope:** Security evidence and Gitleaks allowlist necessity only. No merge to `main`, production binding, deployment, history rewrite, secret rotation, or broad suppression.

## 1. Executive decision

Replace the current scan-count-driven proposal with a proof-driven system. A scan is an experiment, not a proof by itself. Each allowlist claim must have an explicit statement, independently sourced evidence, a falsifiable test, a recorded result, and a fail-closed decision.

The implementation must not derive its expected result from the same production constant or transformation that it is testing. In particular, the current `verify_necessity_report` is not an independent oracle: it checks manifest cardinality and source keys against `EXPECTED_LINE_EXCEPTIONS` in the same validator. Moving that constant to another file without changing the trust relationship would not fix the circularity.

The system will keep four logically separate questions separate:

1. **Identity:** Is this the exact finding at the exact Git object, path, rule, and coordinates?
2. **Provenance:** Can the finding be independently tied to immutable Git content and a pinned scanner/rule definition?
3. **Necessity:** Does removing this particular exception cause the predicted finding to reappear, without unrelated changes?
4. **Adjudication:** Is the reappearing finding understood and documented as non-secret / acceptable to suppress?

A positive answer to one question does not imply the others.

## 2. Baseline facts and unresolved classifications

At the design base, the configuration contains 44 global allowlist entries. The validator declares 27 historical line exceptions. Removing those 27 leaves 17 entries in the diagnostic configuration. PR #629 describes the residual set as 15 baseline entries plus two synthetic fixtures.

These counts are inventory facts, not necessity evidence. Before implementation, the exact 44 entries must be re-parsed from the pinned configuration and mapped to stable entry identifiers. The claimed 15 + 2 classification must be reconciled against actual configuration structure and source evidence; names or descriptions alone are not sufficient classification evidence.

No current evidence establishes necessity for any of the 44 entries. The existing full-history baseline passing with an empty report establishes only that the configured scan currently emits no findings under that configuration. It does not establish that the allowlists are necessary or correctly scoped.

## 3. Proof claims and evidence contracts

Each allowlist receives a stable `allowlist_id` derived from a canonicalized policy record, not from its mutable description text. The evidence ledger records the following claims independently.

| Claim ID | Claim | Minimum evidence | Falsifier |
|---|---|---|---|
| C-ID | A finding identity is exact and unique | Commit, path, rule ID, start/end line and column; strict schema; duplicate check | Any changed coordinate, duplicate, missing, or extra identity |
| C-GIT | The identity refers to immutable source content | Commit object exists; path resolves at that commit; blob object ID; line-range digest | Missing object/path, changed blob, invalid line range, digest mismatch |
| C-RULE | The scanner behavior is reproducible | Pinned Gitleaks version, rule/config digest, invocation digest, exit status, redacted report digest | Version/config drift, incomplete scan, malformed report |
| C-NEC | The exception is causally necessary for the stated finding set | Controlled scan with only the target predicate removed; exact predicted delta; unchanged control inputs | No expected finding, unrelated delta, or additional unexplained finding |
| C-SCOPE | The exception is no broader than required | Predicate-level analysis and counterfactual scan; exact commit/path/line/rule scope | A broader scope suppresses an independently generated control finding |
| C-ADJ | The finding's disposition is justified | Redacted contextual evidence, classification, rationale, provenance references, explicit uncertainty | Active credential evidence, insufficient context, contradictory evidence |
| C-REP | The result is repeatable | Clean independent workspaces, identical pinned inputs, matching canonical output digests | Nondeterminism or unexplained output difference |

Evidence records must carry a schema version, repository identity, base commit, run ID, timestamp, tool versions, input digests, output digests, exit status, and a list of claims supported. Do not store or emit `Secret`, `Match`, raw `Line`, author, commit message, or other sensitive report fields. Diagnostics may expose only safe coordinates and opaque evidence IDs.

## 4. Independent Evidence Oracle

### 4.1 Trust separation

The oracle is a separate implementation and input contract. It must not import or call:

- `EXPECTED_LINE_EXCEPTIONS`;
- `build_necessity_config`;
- `verify_necessity_report`;
- any helper that generates the expected set from the same policy being evaluated.

The oracle consumes a separately reviewed, redacted adjudication manifest and independently reads Git objects and scanner evidence. It validates the manifest against Git content before comparing it with scan output. The production validator and the oracle must not share identity-building or expected-set code; shared constants are prohibited.

A separate file is not, by itself, an independent trust anchor. The design therefore records the manifest digest and the commit that introduced or reviewed it, and requires the CI job to compare evidence against the manifest at the exact checked-out commit. This gives reproducible review provenance, not protection against an authorized actor who can maliciously change both code and evidence. Protected-branch policy or external attestations would be a separate future trust boundary and are not claimed here.

### 4.2 Manifest fields

The redacted historical adjudication manifest must contain, at minimum:

- `schema_version`;
- `finding_id` (stable opaque ID);
- `commit` (full object ID);
- `path`;
- `rule_id`;
- `start_line`, `start_column`, `end_line`, `end_column`;
- `git_blob_oid` for the file at the specified commit;
- `line_range_sha256` computed from exact Git blob bytes using a documented byte-range convention;
- `scanner_version` and `rule_config_sha256`;
- `classification`, `rationale`, `evidence_refs`, and `adjudication_status`.

The manifest must not contain secret material or a copy of the matched line. The inventory's current line digest convention is SHA-256 over the exact UTF-8 bytes of one source line including its line terminator (all 27 historical lines currently resolve to LF-terminated lines). For Gitleaks v8.30.1, the source implementation calculates columns from byte offsets: StartColumn is one-based, and for a single-line match EndColumn corresponds to the inclusive final byte column. The reported columns describe the rule match, not necessarily the extracted secret when a capture group is used. The oracle must preserve raw Git blob bytes, reproduce these semantics, and reject ambiguous or unsupported Unicode/line-ending conversions rather than guess.

### 4.3 Oracle algorithm

1. Parse the manifest with a strict schema: reject unknown fields, missing fields, wrong types, invalid object IDs, invalid paths, and duplicate identities.
2. Resolve each commit and path directly from the Git object database; do not use the working tree as the source of truth.
3. Verify the Git blob object ID and the exact line-range digest independently.
4. Verify that the commit is in the scanned history and that the scan invocation covers it.
5. Verify the pinned scanner version, rule/config digest, and invocation parameters.
6. Canonicalize report identities using a separately implemented routine and compare multisets, not sets, so duplicates cannot disappear.
7. Emit only opaque finding IDs, safe coordinates, mismatch categories, and evidence digests.
8. Return no PASS if any record is malformed, missing, duplicated, extra, unscanned, ambiguous, or not reproducible.

The oracle's expected identity set comes from the independently reviewed manifest, not from the production validator's Python constants. The manifest itself is checked against Git objects and source-line digests.

## 5. Causal necessity experiments

### 5.1 Historical line exceptions (27)

For each of the 27 historical exceptions, establish the counterfactual: with that exact exception removed and all other policy predicates unchanged, the corresponding finding must reappear at the exact identity. A grouped removal of all 27 may be used as an aggregate consistency experiment, but it is not sufficient by itself to establish individual necessity.

The test must also establish that:
- no unrelated finding appears;
- no expected finding is missing;
- the finding belongs to the exact commit/path/rule/coordinate;
- the scanner covered the full intended history;
- the control configuration differs from the baseline only by the target exception(s).

Where interactions exist between exceptions, add pairwise or higher-order experiments derived from overlap analysis. Do not assume independence merely because entries have different descriptions.

### 5.2 Remaining 17 entries

Each remaining entry must first be classified by its actual predicate semantics: commit restriction, path restriction, regex/value restriction, rule targeting, and conjunction/disjunction behavior. Then derive the smallest experiment set that can falsify its claimed scope.

For each entry:
- construct a positive control that should be suppressed by that entry;
- construct one or more negative controls that differ in exactly one relevant dimension and must not be suppressed;
- remove only that entry and measure the exact finding delta;
- compare against the original configuration and an independently defined expected result;
- test interactions where predicates overlap or where Gitleaks applies global versus rule-level allowlists.

A leave-one-out full-history scan may be useful for selected entries, but it is not automatically sufficient or cost-optimal. A blanket count such as “15 individual scans plus one aggregate scan” must not be hard-coded as the proof contract. The final matrix is derived from predicate coverage, overlap analysis, and counterexample requirements. The two synthetic fixtures must remain explicit controls and must not be mistaken for historical production findings.

### 5.3 Scan validity

A scan is valid only if all required commits are present, the process exits with the expected status, the report exists and parses, the pinned scanner/config are used, and the invocation digest matches the declared experiment. Timeout, cancellation, partial history, unsupported merge semantics, missing report, unexpected exit code, or environment drift yields `UNKNOWN` or `CONTRADICTED`, never PASS.

## 6. Adversarial verification

The test suite must attempt to falsify the oracle and the evidence pipeline. Required cases include:

- remove one manifest record;
- add an unexpected record;
- duplicate an identity;
- alter each of the seven identity fields independently;
- alter the blob object ID or line digest;
- substitute a forged or unreachable commit;
- use a path traversal or invalid path encoding;
- change line endings or Unicode representation;
- provide malformed JSON, unknown schema fields, nulls, booleans in numeric fields, and out-of-range coordinates;
- change scanner version, rule config, scan range, or invocation flags;
- truncate the report or simulate a timeout/non-zero scanner exit;
- create a fixture that should be detected but is accidentally suppressed;
- broaden one predicate while retaining the same description;
- introduce overlapping allowlists to test order/interaction assumptions;
- inject secret-like sentinels into raw scanner fields and prove they never reach logs, artifacts, or diagnostics.

Tests must assert observable outputs and process behavior, not reimplement the oracle's algorithm inside the test. Each behavior change follows a recorded red-green-refactor cycle.

## 7. Decision model

Every claim and every experiment receives one of four states:

- `PROVEN`: all required evidence and counterfactual tests pass.
- `DISPROVEN`: a valid experiment falsifies the claim.
- `CONTRADICTED`: independent evidence sources disagree or a reproducibility check diverges.
- `UNKNOWN`: evidence is missing, incomplete, ambiguous, or the experiment did not validly run.

No aggregate PASS may conceal a lower-level `DISPROVEN`, `CONTRADICTED`, or `UNKNOWN` item. The release gate is PASS only when all required claims are PROVEN and all required controls pass. Otherwise it fails closed and reports the exact claim IDs and safe failure categories.

Necessity and benign classification are separate gates. A finding can be proven to reappear when an exception is removed while its non-secret classification remains UNKNOWN. In that case the exception's causal effect is established, but the suppression must not be declared safe or accepted.

## 8. Execution plan (atomic stages)

### Stage 0 — Freeze and inventory
- Pin the source commit and capture the exact 44-entry configuration.
- Generate stable IDs and a semantic predicate inventory.
- Reconcile the claimed 27 + 17 split and the 15 + 2 residual classification.
- Record current test/workflow behavior and all trust dependencies.
- Deliverable: inventory report; no production-code changes.

### Stage 1 — Independent schema and oracle contract
- Define the manifest schema, evidence envelope, canonical identity rules, Git byte/column conventions, and output states.
- Define explicit trust boundaries and non-claims.
- Add schema examples using synthetic, non-secret fixtures only.
- Deliverable: schema and contract tests; no scan matrix execution yet.

### Stage 2 — Oracle TDD
- Add failing tests for Git object provenance, strict schema, duplicate/missing/extra identities, coordinate changes, digest mismatch, forged commit, and redaction.
- Implement a separate oracle with no imports from the production validator.
- Record each red-green-refactor cycle.
- Deliverable: independently executable oracle and focused tests.

### Stage 3 — Causal experiment planner
- Parse all 44 entries and classify the exact predicates and scopes.
- Derive positive/negative controls and overlap experiments.
- Calculate the minimal sufficient scan matrix from coverage, without fixing a scan count in advance.
- Deliverable: deterministic experiment plan and coverage report.

### Stage 4 — Controlled execution
- Run experiments in isolated temporary workspaces with immutable input snapshots.
- Never edit the checked-in `.gitleaks.toml`; generate temporary configs and verify semantic diffs before scanning.
- Store only redacted reports and digests.
- Repeat selected experiments independently to test reproducibility.
- Deliverable: evidence bundle with per-claim states.

### Stage 5 — Hostile audit and gate integration
- Run adversarial tests and verify no secret-bearing fields leak.
- Validate the aggregate gate cannot turn UNKNOWN or CONTRADICTED into PASS.
- Review interactions with the existing full-history and merge-resolution scans.
- Deliverable: hostile-review report and CI integration proposal.

### Stage 6 — Separate draft integration
- Keep the work on a new branch based on the exact PR #629 head.
- Preserve PR #629 and #630; do not rewrite their history.
- Open a Draft PR with only the proof architecture implementation and evidence.
- No merge to `main`, no Production binding, no deployment, and no secret changes.

## 9. Acceptance criteria

The work is not complete until all of the following are true:

1. The oracle does not import or derive expected identities from the production validator.
2. Each historical identity is tied to a real Git object, exact blob, line-range digest, and pinned rule/scanner inputs.
3. Every allowlist has an explicit, falsifiable necessity and scope claim or is marked UNKNOWN with a reason.
4. The experiment matrix is derived from actual predicates and interactions, not a preselected scan count.
5. Positive and negative controls demonstrate both intended suppression and non-suppression boundaries.
6. Adversarial tests reject malformed, forged, duplicated, missing, extra, shifted, truncated, and non-reproducible evidence.
7. No raw secret-bearing report fields appear in logs, test output, artifacts, or diagnostics.
8. Repeated clean executions produce matching canonical evidence digests.
9. Any unresolved claim prevents aggregate PASS.
10. No merge or deployment occurs without a separate explicit authorization.

## 10. Known limitations and explicit non-claims

- Git object and digest verification proves source provenance and content identity; it does not prove that content is non-secret.
- A redacted adjudication rationale is evidence for a classification, not a mathematical proof of benignness.
- Repository-local manifests and code are reviewable and reproducible but are not an external immutable trust anchor against a malicious authorized maintainer.
- A passing CI job proves only the exact checks and inputs executed at that commit.
- No current allowlist-necessity PASS is claimed by this design.
- No claim is made that PR #629, PR #630, or the broader Master Brain integration is ready to merge or deploy.

---

**Current decision:** design approved; implementation must begin only after this inventory and schema contract are converted into focused tests and a reviewed execution plan.