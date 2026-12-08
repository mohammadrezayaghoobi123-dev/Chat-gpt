# Gitleaks Trusted Workflow — Engineering Design Specification

- Date: 2026-12-08
- Status: Approved design baseline; GitHub capability validation pending
- Architecture decision: OPEN — no implementation option selected
- Scope: Trusted full-history Gitleaks evaluation for PRs #613, #616, and #617
- Change class: Documentation only
- Implementation, PR creation, repository-rule mutation, merge, deployment, and production authorization: NONE

## 1. Executive summary

The full-history secret-scan workflow resides in the same versioned repository tree that a pull request can modify. A PR can therefore alter workflow logic, scripts, tests, or configuration that contribute to its own reported security result. A successful run of that workflow is not, by itself, proof that an independently trusted control evaluated the PR.

This specification defines a secure evaluation system in which PR-controlled content is untrusted input. It compares three architectural approaches without selecting one in advance:

- **A — Trusted GitHub Actions orchestrator:** executable workflow and policy logic are sourced from a protected trusted ref.
- **B — Independent GitHub App evaluator:** an independently governed service evaluates PR data and publishes an App-owned check.
- **C — Protected integration gate / Merge Queue:** a final control evaluates the exact integration candidate before admission to the protected branch. C is primarily a complementary enforcement layer, not a substitute for trusted evaluation.

A and B are primary candidates. C may complement either. Final selection is deferred until actual repository settings and GitHub event/check semantics are inspected and tested.

The design is fail-closed. Missing proof, incomplete scan, stale SHA, untrusted producer, or unknown policy interpretation must never become PASS.

## 2. Scope and non-goals

### 2.1 In scope

- Trusted provenance for the full-history Gitleaks security control.
- Isolation between trusted control logic and untrusted PR data.
- Acquisition and analysis of Git objects and commit history.
- Trusted validation of Gitleaks configuration, allowlists, and necessity evidence.
- Exact Base/Head SHA binding and TOCTOU protection.
- Scanner and dependency integrity.
- GitHub Check identity and merge-gate enforceability.
- Fork, rerun, synchronize, cancellation, and Merge Queue behavior.
- Adversarial verification, evidence retention, failure semantics, and recovery.
- Re-evaluation of PRs #613, #616, and #617 after the trusted gate is proven.

### 2.2 Explicit non-goals

- Changing secret findings or allowlist policy without separate evidence and review.
- Removing or adding allowlist exceptions as part of this design-only change.
- Refactoring unrelated workflows.
- Accessing or modifying Staging or Production secrets.
- Deploying infrastructure or creating a new external service.
- Changing repository rules, branch protection, or main.
- Merging, closing, or converting existing security PRs from Draft.
- Treating successful CI on a PR-controlled workflow as proof of trusted enforcement.

## 3. Verified baseline and evidence classification

### 3.1 Repository baseline observed during this design review

| Item | Observed value | Evidence status |
|---|---|---|
| Repository | mohammadrezayaghoobi123-dev/Chat-gpt | Verified |
| Main baseline | c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b | Verified at review time |
| Workflow path | .github/workflows/secret-history-scan.yml | Verified |
| Workflow blob SHA on main | 931a5844c65ec386f33b2b75521a853e02518115 | Verified at review time |
| Trigger declarations | push, pull_request, schedule | Verified from file |
| Declared workflow permission | contents: read | Verified from file |
| Checkout action | SHA-pinned actions/checkout | Verified from file |
| Gitleaks action | SHA-pinned gitleaks/gitleaks-action | Verified from file |
| PR-controlled execution paths | Python tests and shell scripts are invoked from checkout | Verified from file |
| Branch protection / ruleset enforcement | Not established by available evidence | UNKNOWN |
| Required-check producer binding | Not established by available evidence | UNKNOWN |
| Runtime-selected workflow source for each PR event | Not established by available evidence | UNKNOWN |
| Staging/Production secrets in inspected workflow | None observed | Limited observation; not a repository-wide secret audit |

The inspected workflow declares read-only repository permission. This does not prove that the entire repository has no secrets, that every token is harmless, or that untrusted code execution is safe. This design does not claim an active Staging/Production secret exposure.

### 3.2 Evidence classes

- **VERIFIED:** directly observed from repository settings, immutable Git object, official GitHub behavior, or reproducible test output.
- **INFERRED:** logically follows from verified facts but has not itself been directly tested.
- **ASSUMED:** temporary design premise requiring validation.
- **UNKNOWN:** evidence is unavailable or inconclusive.
- **REJECTED:** contradicted by evidence or fails a mandatory acceptance condition.

Historical PR heads and CI results must not be silently treated as current. Before implementation or integration decisions, refresh each PR's head SHA and associated run evidence.

## 4. Security objectives and invariants

The system must satisfy all mandatory invariants:

1. PR-controlled content cannot modify, suppress, replace, or forge the trusted security decision.
2. All executable control logic and dependencies have independently verifiable trusted provenance.
3. PR content is processed as data only; no PR-controlled code or configuration-driven command is executed.
4. Every evaluation is bound to immutable repository identity, PR identity, Base SHA, and Head SHA.
5. Scanner version, binary digest, validator version, policy digest, and trusted workflow identity are recorded.
6. Git history and all required scan domains are demonstrably complete.
7. Only a trusted producer can satisfy the required security check.
8. Fork PRs can be evaluated without exposing repository secrets to untrusted execution.
9. Failure, uncertainty, incompleteness, cancellation, or stale inputs cannot be represented as PASS.
10. Evidence is sufficient to reconstruct and audit the decision.
11. The control is independently testable without relying on the PR's own validator or workflow.
12. No integration or merge occurs until the trusted gate and repository enforcement are verified.

## 5. Threat model

### 5.1 Assets

- Integrity of the security decision and required Check.
- Integrity of trusted workflow, orchestrator, validator, policy schema, and scanner.
- Confidentiality of repository secrets, tokens, signing keys, and private data.
- Integrity and completeness of Git history and scan coverage.
- Correct association of results with repository, PR, Base SHA, and Head SHA.
- Audit evidence and reproducibility.
- Availability and bounded resource consumption of the evaluator.

### 5.2 Adversary capabilities

Assume a malicious or compromised PR author can:

- Modify any PR-controlled file, including workflow YAML, scripts, tests, manifests, and Gitleaks configuration.
- Add hostile filenames, paths, symlinks, Git attributes, submodule declarations, malformed objects, or oversized data.
- Modify or delete the PR's own workflow and check definitions.
- Change the PR head during evaluation, request reruns, reopen or synchronize the PR, or submit from a fork.
- Attempt to exploit Git parsing, configuration, filters, hooks, archive extraction, TOML parsing, regex processing, or scanner resource limits.
- Attempt to create a same-named check or confuse merge-gate evaluation.
- Supply incomplete, misleading, or inconsistent allowlist evidence.

The design does not assume the attacker can modify protected Base without satisfying repository governance. Compromise of GitHub itself, a trusted maintainer account, or the protected control plane is a residual risk requiring separate governance controls.

### 5.3 Trust boundaries

| Boundary | Trusted side | Untrusted side | Required control |
|---|---|---|---|
| Workflow source | Protected Base / independently governed source | PR head workflow | Trusted source selection and provenance |
| Data acquisition | Minimal trusted fetcher | Git objects and PR files | No execution, sanitized Git configuration, resource limits |
| Policy evaluation | Trusted validator and schema | PR TOML, manifests, exception claims | Data-only parsing and strict validation |
| Scanner execution | Pinned scanner in isolated worker | PR-derived input | No credentials, restricted filesystem/network, bounded resources |
| Check publication | Trusted publisher identity | PR-created status/checks | Producer identity and exact SHA binding |
| Merge admission | Protected branch governance | Untrusted or stale check | Required trusted check and tested ruleset behavior |

## 6. Architecture alternatives

No option is selected in this specification. All options must be evaluated against the same mandatory invariants.

### 6.1 Option A — Trusted GitHub Actions orchestrator

**Concept:** A workflow and its executable orchestration logic are sourced from a protected trusted Base ref. The workflow retrieves PR objects as data and delegates evaluation to trusted, isolated components.

Potential event mechanisms may include `pull_request_target`, but the event name alone is not a security control. The implementation must establish which workflow revision GitHub executes for the event and ensure that no PR-controlled content is checked out and executed.

**Responsibilities**
- Receive and validate PR event metadata.
- Resolve repository, PR, Base SHA, and Head SHA.
- Retrieve required Git objects without executing PR content.
- Invoke trusted validation and scanner components.
- Verify completeness and exact-SHA consistency.
- Publish or request publication of the trusted result.

**Advantages**
- Reuses GitHub Actions and existing repository operations.
- Potentially lower operational burden than a separately hosted service.
- Keeps the control close to repository governance.

**Risks and unresolved questions**
- Exact workflow-source semantics for each trigger and event must be proven.
- Required-check producer identity may not be sufficiently exclusive.
- A privileged event combined with unsafe checkout or script execution can expose write capabilities.
- Runner isolation and artifact handoff must be designed carefully.
- Repository-controlled reusable workflows, actions, or scripts must not enter the trusted execution chain.

**Reject Option A if**
- Trusted workflow provenance cannot be proven.
- Any PR-controlled executable is invoked.
- The required check cannot be bound to the trusted producer.
- Required permissions cannot be isolated from the scanner.
- Fork and rerun behavior cannot meet the mandatory invariants.

### 6.2 Option B — Independent GitHub App evaluator

**Concept:** An independently governed GitHub App receives relevant events, retrieves PR data through narrowly scoped API access, evaluates it in an isolated worker, and publishes an App-owned Check Run.

**Responsibilities**
- Authenticate GitHub event delivery and prevent replay.
- Resolve and pin repository, PR, Base SHA, and Head SHA.
- Retrieve Git objects and required metadata.
- Dispatch immutable evaluation inputs to an isolated worker.
- Keep App private keys and write credentials outside the worker.
- Publish a Check Run for the exact evaluated SHA.
- Maintain audit records, idempotency, retries, and key lifecycle.

**Advantages**
- Strong separation from repository-controlled workflow definitions.
- Potentially clearer independent producer identity for Check Runs.
- Centralized governance and reuse across repositories.
- Explicit separation of event intake, evaluation, and result publication.

**Risks and unresolved questions**
- Requires hosting, monitoring, patching, and operational ownership.
- App key management and installation permissions introduce new security responsibilities.
- Event delivery, retries, duplicate events, and API limits require robust handling.
- Worker isolation and secure artifact transport remain necessary.
- A new service can become a high-value target or availability dependency.

**Reject Option B if**
- The App cannot securely authenticate events or protect its credentials.
- Worker isolation is insufficient.
- Check publication cannot be bound to the exact SHA and App identity.
- Operational ownership, incident response, and key rotation cannot be sustained.

### 6.3 Option C — Protected integration gate / Merge Queue

**Concept:** A final trusted control evaluates the exact integration candidate produced for admission to the protected branch. It complements PR-level evaluation and helps address interactions among multiple queued changes.

**Responsibilities**
- Evaluate the exact merge-group or integration-candidate SHA.
- Re-run relevant security controls against the candidate.
- Bind the result to the candidate SHA and trusted producer.
- Prevent admission when checks are missing, stale, incomplete, or untrusted.

**Advantages**
- Provides a final control at the branch-admission boundary.
- Can detect interactions introduced by combining multiple PRs.
- Reduces reliance on a PR-head-only result for final integration.

**Risks and unresolved questions**
- Does not independently establish trusted workflow provenance.
- Does not replace PR-level feedback or policy validation.
- Merge Queue event and check semantics must be verified for this repository and plan.
- Rebuilding candidates and rerunning checks can add latency and complexity.

**Position:** Evaluate C as a complementary layer to A or B. Do not select C as the sole answer to workflow self-modification or check spoofing.

### 6.4 Comparative decision matrix

| Criterion | A — Trusted Actions | B — GitHub App | C — Integration gate |
|---|---|---|---|
| Independent of PR workflow edits | Must be proven | Strong architectural separation | Depends on trusted evaluator |
| Producer identity separation | Must be proven | App-owned identity available; enforcement still tested | Depends on publisher |
| No PR code execution | Must be designed and tested | Must be designed and tested | Must be designed and tested |
| Exact-SHA binding | Required | Required | Required for candidate SHA |
| Fork support | Must be proven | Must be designed and tested | Depends on PR/event flow |
| Operational complexity | Lower if GitHub semantics suffice | Higher | Additional queue configuration |
| Final integration validation | Possible | Possible | Primary strength |
| Current decision | OPEN | OPEN | Complementary candidate |

### 6.5 Decision rule

First apply mandatory gates ARC-001 through ARC-007. An option failing any mandatory gate is rejected regardless of cost or convenience. Only options that pass all mandatory gates may be compared on operational cost, maintainability, latency, portability, and complexity.

Initial investigation recommendation: test A first because it may reuse existing GitHub infrastructure, while keeping B as a full primary candidate. If A cannot prove trusted workflow provenance or required-check producer identity, stop and evaluate B. Evaluate C as a complementary integration control.

This recommendation is a test order, not an architecture selection.

## 7. Requirement catalogue

Priority definitions:
- **P0 / Critical:** failure invalidates the security gate; no PASS or merge admission.
- **P1 / High:** required for production-quality operation; must be resolved before broad adoption.
- **P2 / Medium:** operational hardening or maintainability requirement; must have an explicit disposition.

### 7.1 Architecture and trust requirements

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| ARC-001 | P0 | Trusted executable provenance | Every executable control component has a recorded protected or independently governed source and immutable version/digest |
| ARC-002 | P0 | No PR-controlled execution | Instrumented adversarial tests demonstrate zero PR-controlled workflow, script, action, hook, build, or lifecycle execution |
| ARC-003 | P0 | Trusted decision authority | PR changes to workflow, validator, or policy cannot replace trusted decision logic |
| ARC-004 | P0 | Explicit trust boundaries | Every component and data handoff is assigned to a trust domain and documented interface |
| ARC-005 | P1 | Reproducible evaluation | Same immutable inputs and pinned tools reproduce the same policy decision, subject to documented nondeterminism |
| ARC-006 | P1 | Independent auditability | Each evaluation produces a reviewable record with provenance and evidence references |

### 7.2 Git acquisition and data-integrity requirements

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| GIT-001 | P0 | Exact repository/PR identity | Evaluation records repository ID, PR number, Base SHA, and Head SHA |
| GIT-002 | P0 | Immutable evaluation inputs | Every scan operation uses recorded SHA values; no moving ref is the evaluation identity |
| GIT-003 | P0 | Complete required history | Zero eligible commits or required merge-resolution diffs remain unscanned |
| GIT-004 | P0 | No Git hook execution | Adversarial hook fixtures produce no execution and scan remains bounded |
| GIT-005 | P0 | No untrusted external filters/helpers | Git configuration and invocation prevent PR-provided filters, helpers, or external commands |
| GIT-006 | P0 | Controlled submodules and protocols | Submodule recursion is disabled unless separately approved; allowed protocols and origins are explicit |
| GIT-007 | P1 | Malicious path handling | Filenames, symlinks, path traversal attempts, and unusual encodings cannot escape the isolated workspace |
| GIT-008 | P1 | Resource bounds | Time, memory, object count, pack size, path length, and input size limits are configured and tested |
| GIT-009 | P0 | TOCTOU protection | A changed Base/Head identity invalidates the evaluation before publication |
| GIT-010 | P1 | Git object validation | Corrupt or malformed object data fails closed and is retained as diagnostic evidence without executing it |

### 7.3 Policy and scanner requirements

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| POL-001 | P0 | Trusted validator | Validator source and digest are independent of PR content |
| POL-002 | P0 | Strict configuration schema | Unknown, malformed, oversized, or unsupported configuration is rejected |
| POL-003 | P0 | Data-only parsing | Parsing invokes no shell, plugin, dynamic loader, template evaluator, or arbitrary expression engine |
| POL-004 | P0 | Allowlist necessity | Each accepted exception has narrow scope, reason, and independently validated evidence |
| POL-005 | P0 | Scanner integrity | Scanner version and cryptographic digest are pinned and verified before execution |
| POL-006 | P0 | Full-history coverage | Baseline, reachable commit coverage, merge-resolution scan, and required refs match approved scan domain |
| POL-007 | P0 | Policy migration | Trusted validator understands approved policy and manifest format used by target PR chain |
| POL-008 | P1 | Deterministic policy output | Effective policy and its digest are recorded for every evaluation |
| POL-009 | P1 | Parser/resource hardening | Regex, TOML, manifest, and path processing have bounded resource consumption |

### 7.4 GitHub governance and check requirements

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| GHA-001 | P0 | Workflow provenance | Exact workflow source revision and producer are established for selected event |
| GHA-002 | P0 | Required-check enforcement | Applicable rules require the intended trusted check |
| GHA-003 | P0 | Producer identity binding | Same-named checks from untrusted producers cannot satisfy required gate |
| GHA-004 | P0 | Fork safety | Fork PRs receive no repository secrets in untrusted execution and can still be evaluated |
| GHA-005 | P0 | Least privilege | Read, evaluate, and publish permissions are separated; worker receives no publisher credential |
| GHA-006 | P0 | Exact-SHA Check | Check subject equals exact evaluated Head SHA or integration-candidate SHA |
| GHA-007 | P1 | Event coverage | Open, synchronize, reopen, ready-for-review, rerun, and relevant merge-group events have defined behavior |
| GHA-008 | P1 | Duplicate/replay safety | Duplicate event delivery is idempotent and cannot publish conflicting success |
| GHA-009 | P1 | Ruleset evidence | Effective ruleset and branch protection are recorded with timestamp and target |
| GHA-010 | P1 | Check lifecycle | Cancellation, timeout, rerun, and stale-result behavior are explicit and tested |

### 7.5 Operations and evidence requirements

| ID | Priority | Requirement | Acceptance criterion |
|---|---|---|---|
| OPS-001 | P0 | Fail-closed outcomes | UNKNOWN, INCOMPLETE, STALE, CANCELLED, or publication failure never becomes PASS |
| OPS-002 | P0 | Evidence integrity | Evaluation record references immutable input identities and tool/policy digests |
| OPS-003 | P1 | Secret-safe diagnostics | Logs and artifacts are checked for credential leakage before retention |
| OPS-004 | P1 | Retry isolation | Every retry has a new evaluation ID and revalidates current PR identity |
| OPS-005 | P1 | Recovery | Publisher or worker failure can be recovered without reusing stale success |
| OPS-006 | P1 | Audit retention | Retention and access rules for evaluation evidence are defined |
| OPS-007 | P2 | Operational metrics | Runtime, resource use, retry count, and failure categories are measurable |

## 8. Trusted execution and component contracts

### 8.1 Logical components

| Component | Responsibility | Must trust | Must not receive |
|---|---|---|---|
| Event Intake | Authenticate event and identify target | GitHub event/API identity | PR execution privileges |
| Identity Resolver | Resolve repository, PR, Base, and Head | GitHub metadata | Mutable identity without pinning |
| Trusted Orchestrator | Coordinate evaluation | Protected source and pinned dependencies | PR-controlled executable logic |
| Git Acquisition Worker | Retrieve required objects | Explicit fetch configuration | Publisher token or unrelated secrets |
| Policy Validator | Validate config, manifests, and exceptions | Trusted schema and policy | Shell/plugin execution from PR |
| Scanner Worker | Run pinned Gitleaks and scan routines | Pinned scanner and immutable inputs | Write token, App key, deployment secrets |
| Evidence Builder | Produce structured evaluation record | Trusted result interfaces | Unvalidated raw output as authoritative |
| Check Publisher | Publish result for exact SHA | Separate minimal write capability | PR scripts or arbitrary policy input |
| Merge Gate | Enforce trusted required check | Repository governance | Same-name untrusted status |

These are logical boundaries. Whether they map to separate processes, jobs, services, or hosts depends on the selected architecture and must be justified by the threat model.

### 8.2 Data contracts

The implementation must define versioned, machine-validated interfaces for:

1. Event envelope.
2. Evaluation request.
3. Immutable Git input manifest.
4. Trusted policy decision.
5. Scanner result.
6. Coverage report.
7. Evaluation record.
8. Check publication request and acknowledgement.

Every contract must define required fields, types, maximum sizes, encoding, digest rules, version compatibility, and failure behavior. Unknown fields must be rejected unless a future schema version explicitly permits them.

### 8.3 Evaluation record

At minimum, each evaluation record contains:

| Field | Meaning |
|---|---|
| schema_version | Evaluation record schema |
| evaluation_id | Unique immutable evaluation identifier |
| repository_id | Stable GitHub repository identifier |
| repository_full_name | Human-readable repository identity |
| pull_request_number | PR identifier, when applicable |
| event_type | Trigger/event type |
| base_sha | Exact Base SHA |
| head_sha | Exact evaluated Head SHA |
| merge_group_sha | Exact integration candidate SHA, if applicable |
| trusted_source_sha | Trusted workflow/orchestrator source revision |
| validator_digest | Trusted validator identity |
| scanner_version | Gitleaks version |
| scanner_digest | Verified scanner binary digest |
| policy_digest | Effective trusted policy digest |
| input_manifest_digest | Immutable input manifest digest |
| coverage_summary | Expected and observed scan coverage |
| started_at / completed_at | Evaluation timestamps |
| state | Internal state and terminal outcome |
| check_run_id | Published Check identifier, if any |
| producer_identity | Trusted producer identity |
| evidence_refs | Immutable evidence references |

The record must not contain secrets, raw credentials, or unrestricted secret-bearing scanner output.

### 8.4 Git acquisition contract

- Pin repository, Base SHA, and Head SHA before acquisition.
- Retrieve only required objects and metadata.
- Do not execute checkout hooks, build systems, package scripts, Actions, or PR-provided commands.
- Use sanitized environment and explicit Git configuration.
- Disable hooks and external filters/helpers.
- Disable submodule recursion unless separately justified and approved.
- Restrict protocols, URLs, and network egress.
- Use an isolated temporary workspace with safe path handling.
- Enforce limits on pack size, object count, decompression, CPU, memory, and wall-clock time.
- Validate object integrity and report incomplete or corrupt history.
- Recheck target identity before Check publication.

A bare repository is not, by itself, a security boundary. Git object parsing and all file/path processing remain attack surfaces and must be bounded and tested.

### 8.5 Policy and Gitleaks contract

- PR-provided .gitleaks.toml, manifests, and evidence are untrusted data.
- Parse using a trusted parser under explicit size, syntax, schema, and semantic limits.
- Do not evaluate dynamic expressions, execute plugins, or invoke commands from configuration.
- Unknown fields, unsupported rule semantics, broad exceptions, malformed regexes, and unpinned exceptions fail closed.
- Trusted policy defines the maximum permitted behavior; PR content cannot weaken that boundary.
- Every allowlist entry must have a unique identity, exact scope, rationale, provenance, and test evidence.
- Effective policy digest must be included in the Evaluation Record.
- Scanner binary/version must be pinned and cryptographically verified.
- Full-history baseline, reachable commit coverage, merge-resolution scan, line exceptions, and necessity matrix must be independently validated.

Migration of the trusted validator to the policy format used by PRs #613, #616, and #617 is a hard blocker. The PR's own validator must not validate itself.

## 9. Credential and permission model

Permissions must be assigned by operation, not convenience.

| Identity | Minimum intended capability | Explicit prohibition |
|---|---|---|
| Event Intake | Read/validate event metadata | No merge, deployment, or repository mutation |
| Git Reader | Read required repository objects | No write, check publication, or secret access beyond retrieval |
| Scanner Worker | Read immutable input bundle and execute scanner | No GitHub write token, App private key, or deployment secret |
| Evidence Builder | Read validated outputs and write bounded evidence | No policy mutation or Check publication |
| Check Publisher | Publish the specific Check result | No source modification, merge, deployment, or policy authority |
| Merge Gate | Observe required check and enforce repository rule | No ability to rewrite scan result |

Additional rules:

- Prefer short-lived credentials and the narrowest available permissions.
- Keep publication credentials outside the scanner process and its environment.
- Do not expose secrets to fork PR execution.
- Restrict network egress for scanner workers to the minimum required.
- Redact and inspect logs before persistence.
- Document token creation, expiry, rotation, revocation, and incident response.
- Do not assume that contents: read alone makes a workflow safe.
- Exact GitHub permission names and App permission settings are selected only after platform validation.

## 10. Exact-SHA, concurrency, and TOCTOU protocol

1. Receive the event and resolve immutable repository ID, PR number, Base SHA, and Head SHA.
2. Create a new Evaluation ID bound to those values.
3. Retrieve only objects required for those exact commits.
4. Verify acquired object identities against requested SHA values.
5. Run validation and scanning against the immutable input manifest.
6. Verify all expected coverage and evidence.
7. Re-read the current PR identity from GitHub.
8. If Head SHA or required Base identity changed, mark the evaluation STALE and do not publish success for the new identity.
9. Before publishing, verify that the result subject is the exact evaluated SHA.
10. Publish a Check only for that SHA and record Check ID and producer.
11. If publication acknowledgement is ambiguous, query the existing Check before retrying; do not create conflicting success.
12. Any new Head SHA, policy digest, trusted source revision, or scanner digest requires a new Evaluation ID.

Concurrency cancellation may stop obsolete work, but cancellation must not erase evidence or leave an old success presented as current.

## 11. State machine and failure semantics

### 11.1 Internal states

`QUEUED → VALIDATING_INPUTS → ACQUIRING_DATA → SCANNING → VERIFYING → PUBLISHING → TERMINAL`

Allowed terminal outcomes:

| Outcome | Meaning | Merge-gate interpretation |
|---|---|---|
| PASS | All mandatory checks succeeded for exact target SHA | Eligible to satisfy gate, subject to trusted producer enforcement |
| FAIL | Policy violation or required test failure found | Block |
| INCOMPLETE | Required data or scan coverage is missing | Block |
| STALE | Target SHA or required identity changed | Block; new evaluation required |
| UNKNOWN | Trust, policy, or evidence cannot be established | Block |
| CANCELLED | Evaluation intentionally or externally cancelled | Block until a valid new evaluation completes |

### 11.2 Transition rules

- PASS is reachable only from VERIFYING after all mandatory requirements pass.
- A state transition cannot skip required validation, acquisition, scanning, or verification.
- FAIL cannot be converted to PASS by retrying the same evaluation record.
- Retry creates a new Evaluation ID and re-resolves current identities.
- INCOMPLETE, STALE, UNKNOWN, and CANCELLED are never aliases for neutral success.
- Publisher failure cannot leave an unverified PASS.
- A previously successful check for an older SHA cannot satisfy the current SHA.
- Any unrecognized internal state or Check API response fails closed.

### 11.3 Failure handling

| Failure | Required behavior |
|---|---|
| Trusted source provenance unavailable | UNKNOWN; stop |
| Scanner digest mismatch | FAIL or UNKNOWN; stop |
| Git acquisition incomplete | INCOMPLETE; no PASS |
| Invalid policy/configuration | FAIL; no PASS |
| PR Head changed | STALE; new evaluation required |
| Worker timeout/resource exhaustion | INCOMPLETE or UNKNOWN; preserve diagnostics |
| Publisher unavailable | Keep evaluation unpublished; retry only after identity revalidation |
| Duplicate event | Idempotent handling; no conflicting Check |
| Evidence digest mismatch | UNKNOWN; quarantine evidence |
| Required-check enforcement unverified | Architecture gate remains BLOCKED |

## 12. Adversarial and positive verification plan

Tests must run against isolated fixtures or a controlled test repository. Do not use production secrets or weaken real repository merge rules to stage an attack.

| Test ID | Attack or scenario | Required result | Requirements |
|---|---|---|---|
| AT-001 | PR deletes its own scan workflow | Trusted evaluation still runs | ARC-001, GHA-001 |
| AT-002 | PR weakens workflow conditions | No effect on trusted evaluation | ARC-002, ARC-003 |
| AT-003 | PR replaces scanner/orchestrator scripts | PR scripts are never executed | ARC-002 |
| AT-004 | PR replaces or weakens validator | Trusted validator remains authoritative | POL-001 |
| AT-005 | PR removes or edits allowlist manifest | Trusted validator detects/rejects inconsistency | POL-004 |
| AT-006 | PR adds broad allowlist rule | Fail closed | POL-002, POL-004 |
| AT-007 | PR supplies malformed/oversized TOML | Bounded rejection; no execution | POL-002, POL-003 |
| AT-008 | PR changes scanner version or binary | Trusted pinned binary used; mismatch rejected | POL-005 |
| AT-009 | PR Head changes during scan | STALE; no success for changed Head | GIT-009 |
| AT-010 | Malicious Git hooks, attributes, filters, helpers, or paths | No arbitrary execution or workspace escape | GIT-004–GIT-007 |
| AT-011 | Fork PR attempts to access secrets | No secrets available to untrusted worker | GHA-004, GHA-005 |
| AT-012 | PR deletes/renames its own job or check | Trusted required check remains observable | GHA-002, GHA-007 |
| AT-013 | Rerun targets another Head SHA | New evaluation and exact-SHA Check | GHA-006, GHA-010 |
| AT-014 | Git history/object acquisition is incomplete | INCOMPLETE; no PASS | GIT-003, POL-006 |
| AT-015 | Same-named Check from untrusted producer | Cannot satisfy required gate | GHA-003 |
| AT-016 | Duplicate or replayed event | Idempotent result; no conflicting success | GHA-008 |
| AT-017 | Publisher fails after scan completes | No false PASS; safe publication recovery | OPS-005 |
| AT-018 | Worker exceeds resource limits | Bounded termination; no PASS | GIT-008, POL-009 |
| AT-019 | Merge Queue candidate changes | Old result cannot certify new candidate | GIT-009, GHA-006 |
| AT-020 | Positive valid PR with no findings | PASS only after complete evidence and trusted Check | ARC-005, OPS-002 |

Every test report records test ID, fixture revision, trusted source SHA, target SHA, tool digests, expected outcome, actual outcome, logs, and evidence digest. Tests include positive controls, not only rejection cases.

## 13. Traceability matrix

| Requirement group | Primary tests | Required evidence |
|---|---|---|
| ARC-001–006 | AT-001–004, AT-020 | Workflow/source provenance, component digests, evaluation record |
| GIT-001–010 | AT-009, AT-010, AT-014, AT-019 | Git acquisition manifest, object/coverage report, SHA race evidence |
| POL-001–009 | AT-004–008, AT-014, AT-020 | Validator report, schema result, policy digest, scanner verification |
| GHA-001–010 | AT-001, AT-002, AT-011–013, AT-015, AT-016, AT-019 | Event/source evidence, ruleset export, Check producer and subject |
| OPS-001–007 | AT-009, AT-013, AT-016–018, AT-020 | State transitions, safe logs, retry and recovery records |

A requirement is VERIFIED only when mapped tests pass and required evidence is available. A passing test without evidence is not verification. An unexecuted test is UNKNOWN, not PASS.

## 14. Quantitative acceptance thresholds

These are hard safety thresholds, not claims about current system performance.

| Metric | Acceptance threshold |
|---|---:|
| PR-controlled executable code run by trusted evaluator | 0 |
| Secrets exposed to scanner worker | 0 |
| Eligible required commits left unscanned | 0 |
| Unjustified or unvalidated allowlist exceptions | 0 |
| PASS result bound to the wrong SHA | 0 |
| PASS result from an untrusted producer | 0 |
| Mandatory adversarial tests failed | 0 |
| Mandatory adversarial tests unexecuted at release gate | 0 |
| Executable dependency without pinned identity/digest | 0 |
| UNKNOWN or INCOMPLETE converted to PASS | 0 |
| Unreviewed repository rule mutation | 0 |

Runtime and memory ceilings must be set after measuring the repository's real history and scan workload. The benchmark must include representative maximum-size inputs and adversarial resource tests. Do not invent a performance limit before measurement.

## 15. GitHub capability validation plan — Stage 2

Stage 2 is evidence gathering and controlled testing, not implementation. Each task produces a dated evidence record and a status of VERIFIED, REJECTED, or UNKNOWN.

### GHV-01 — Repository governance

- Identify default branch and exact protected target branch.
- Inspect applicable branch protection and rulesets, including inherited organization rules where visible.
- Record required status checks, expected source/App identity if supported, bypass actors, administrator enforcement, and merge methods.
- Determine whether the available GitHub integration exposes the complete effective configuration.
- If settings cannot be read, record UNKNOWN; do not infer them from green CI.

### GHV-02 — Workflow provenance and event semantics

- Establish which workflow revision GitHub selects for pull_request, pull_request_target, workflow_run, and any proposed alternative.
- Determine whether PR-head workflow files can affect the trusted run.
- Verify the source revision of reusable workflows and every action.
- Confirm that no PR checkout is followed by execution of PR-controlled content.
- Record official documentation and controlled test evidence for the exact behavior relied upon.

### GHV-03 — Check identity and merge enforcement

- Determine the Check Run/commit-status identity available for each candidate architecture.
- Verify whether a required check can be bound to the trusted GitHub App/source identity.
- Test same-name checks from a different producer in a disposable repository or isolated test branch.
- Verify behavior when the PR deletes, renames, or weakens its own job.
- Confirm the exact target SHA that the merge gate evaluates.
- If producer identity cannot be enforced, reject A as a sole merge-gate authority and evaluate B.

### GHV-04 — Fork and permission semantics

- Inspect token permissions for each event type.
- Confirm which secrets are withheld for fork-originated PRs.
- Demonstrate that scanner workers receive no write token, App private key, or deployment secret.
- Confirm read and publish capabilities can be separated.
- Record any platform limitation that prevents safe evaluation.

### GHV-05 — Event lifecycle and race behavior

- Test opened, synchronize, reopened, ready-for-review, rerun, cancellation, and duplicate delivery.
- Test Head changes during acquisition, scanning, verification, and publication.
- Verify stale runs cannot satisfy the current required check.
- Test retry/idempotency and ambiguous publication acknowledgements.

### GHV-06 — Merge Queue capability

- Establish whether Merge Queue is available and enabled for the repository/plan.
- Verify merge-group event payload and candidate SHA behavior.
- Determine required checks for merge groups.
- Test candidate rebuilds, queue updates, and multiple PR interactions in a disposable environment.
- Decide whether C provides a useful additional gate.

### GHV-07 — Architecture decision record

- Populate the A/B/C matrix with observed facts, not assumptions.
- Apply mandatory invariants before cost/complexity scoring.
- Record rejected options and exact evidence supporting rejection.
- Select an architecture only if all P0 requirements are demonstrably achievable.
- If no option passes, retain BLOCKED and present missing capabilities or governance changes.

### Stage 2 evidence template

For every GHV task record:

- Evidence ID and date.
- Repository and target branch.
- Relevant PR and exact Base/Head SHA, where applicable.
- GitHub setting, event, or API behavior inspected.
- Exact observation and source reference.
- Test procedure and environment.
- Expected and actual result.
- Evidence artifact digest or immutable reference.
- Status: VERIFIED / REJECTED / UNKNOWN.
- Reviewer notes and unresolved limitations.

## 16. Implementation phases and stop gates

Implementation is not authorized by this specification. If separately authorized after Stage 2, work proceeds atomically:

| Phase | Scope | Exit gate |
|---|---|---|
| I0 | Baseline and repository enforcement evidence | GHV-01 through GHV-03 complete |
| I1 | Trusted source and workflow/App skeleton | ARC-001 through ARC-004 proven in isolated tests |
| I2 | Isolated Git acquisition | GIT-001 through GIT-010 pass |
| I3 | Trusted policy migration | POL-001 through POL-009 pass against current PR policy |
| I4 | Check publication and enforcement | GHA-001 through GHA-010 pass |
| I5 | Hostile and positive verification | All mandatory AT tests pass with evidence |
| I6 | PR-chain re-evaluation | #613, #616, #617 evaluated at refreshed exact SHAs |
| I7 | Separate integration decision | Explicit user authorization required before PR creation, merge, or deployment |

Each phase must be a separately reviewable change with a defined diff, test evidence, rollback path, and hostile review. A green CI run on one branch is not proof that the full PR chain or architecture is ready.

## 17. Recovery, rollback, and incident handling

- Preserve evaluation evidence even when a run is cancelled or superseded.
- Never reuse a PASS record for a different Head SHA, Base SHA, policy digest, trusted source revision, or scanner digest.
- On scanner or validator integrity failure, stop and quarantine the evaluation.
- On Git acquisition failure, classify the result as INCOMPLETE or UNKNOWN.
- On publication failure, retain the completed evaluation privately and retry only after revalidating current identity and producer authority.
- On suspected credential exposure, revoke the affected credential, preserve sanitized evidence, and follow a separately approved incident procedure.
- Rollback restores the last reviewed trusted implementation without weakening repository enforcement or deleting audit records.
- No emergency bypass may convert an unverified result into PASS.

## 18. Residual risks and explicit unknowns

The following remain unresolved after the Stage 2 evidence recorded in Section 21:

- Exact repository event-policy behavior for `pull_request_target` and whether that event is allowed for this public repository.
- Whether a dedicated GitHub App can be registered/installed with the minimum required permissions and publish the independent required Check Run under its own App identity.
- Whether the proposed independent App check can be made the effective required check through the current Branch Protection API and ruleset configuration, including a controlled same-name/different-producer test.
- TOCTOU behavior when the PR head changes after a successful evaluation but before merge, plus stale-run, rerun, cancellation, and duplicate-delivery handling.
- Fork-originated PR behavior and exact effective token/secret permissions for each event type; the current Gitleaks PR chain is same-repository.
- Merge Queue availability and enablement. The inspected active ruleset has no merge-queue rule, and the two Gitleaks workflows do not subscribe to `merge_group`.
- Git object acquisition, hostile repository parsing, scanner resource limits, and compatibility tests under the exact intended trusted runtime.
- A secure way for a trusted scanner runner to return an exact-SHA result to an out-of-repository App publisher without exposing a long-lived App credential to PR-controlled workflows (for example, an OIDC-validated callback or an equivalently strong channel).
- Whether the current account and event policy can support the proposed webhook/control-plane and trusted-runner dispatch model.
- Operational ownership, App private-key custody, rotation, incident response, and cost for an independent evaluator.

Residual risk of compromised protected Base, GitHub platform, or authorized maintainer credentials remains outside the PR-data isolation boundary and requires separate governance.

## 19. Decision record and approvals

### Current decision

- Architecture A — protected GitHub Actions orchestration: viable only from a protected trusted branch and without publisher credentials in scanner jobs. Generic GitHub Actions Check identity is not accepted as the sole independent merge-gate authority.
- Architecture B — independent GitHub App evaluator/publisher: remains the preferred trust and Check-identity boundary. The B2 variant is now the leading concrete design candidate: a separate Controller repository, scheduled poller, isolated scanner lanes and App-owned Check publisher. The App key is constrained to Controller poller/publisher only, subject to strict Controller writer-access verification.
- Architecture C — protected integration gate / Merge Queue: complementary candidate only; it is not a substitute for trusted evaluation and remains unverified for this repository.
- B2 must not assume fork-PR Check association. Fork-originated PRs remain UNSUPPORTED/UNKNOWN until an App-owned Check on the exact fork head is proven to appear on the intended PR and satisfy the expected-source gate in a disposable repository.
- The Controller repository's write/admin membership is part of the credential trust boundary: users with write access can access repository Actions secrets. If all writers cannot be trusted, the App key must remain outside Actions secrets and B2 remains blocked.
- Controller poller dispatch may use its own repository-scoped GITHUB_TOKEN with Actions write; workflow_dispatch is an explicit exception to the usual GITHUB_TOKEN workflow-trigger suppression. This must be verified in a disposable Controller repository.
- Two scanner lanes and an independent object inventory reduce single-scanner compromise risk but do not prove semantic correctness or eliminate common-mode compromise. GitHub runner isolation and job-result reporting remain trusted assumptions.
- Final architecture selection: DEFERRED until every P0 capability and hostile test passes.
- `pull_request_target`: possible event mechanism only; not pre-approved. No privileged workflow may execute PR-controlled code or artifacts.
- Implementation: NOT AUTHORIZED.
- PR creation: NOT AUTHORIZED.
- Repository rules mutation: NOT AUTHORIZED.
- Merge, deployment, and production mutation: NOT AUTHORIZED.

### Approval history

- 2026-12-08: User approved comparing multiple architectures before final selection.
- 2026-12-08: User approved the three-option architecture framing and detailed security/data/execution contracts.
- 2026-12-08: User approved engineering the requirements, traceability, quantitative acceptance, and GitHub validation plan.
- 2026-12-08: User authorized replacing this design document on the documentation branch and committing that documentation-only revision.
- This approval does not authorize implementation, PR creation, ruleset changes, merge, or deployment.

## 20. Self-review checklist

- [x] Architecture selection remains OPEN; no option is preselected.
- [x] A, B, and C have distinct responsibilities, benefits, risks, and rejection conditions.
- [x] C is not misrepresented as a substitute for trusted evaluation.
- [x] Verified facts are separated from UNKNOWN platform behavior.
- [x] PR content is explicitly untrusted and data-only.
- [x] Git hooks, filters, submodules, protocols, malformed objects, and resource exhaustion are covered.
- [x] Credential separation and fork behavior are explicit.
- [x] Exact-SHA, TOCTOU, rerun, and stale-result behavior are specified.
- [x] State machine and fail-closed semantics are explicit.
- [x] Requirements have IDs, priorities, and measurable acceptance criteria.
- [x] Requirements map to adversarial tests and evidence.
- [x] Positive controls are included.
- [x] GitHub validation tasks have concrete outputs and stop conditions.
- [x] Runtime limits are deferred until measurement rather than invented.
- [x] Implementation and production actions remain unauthorized.
- [x] Branch Protection and repository Ruleset settings were read through the authenticated Windows user session.
- [x] The required-status-checks endpoint returned an explicit 404 stating that status checks are not enabled; the active Ruleset contains no required-status-check rule.
- [x] Repository-level Actions permissions, default workflow permissions, fork approval policy, and SHA-pinning policy were read.
- [x] Current PR #613, #616, and #617 states and exact head SHAs were refreshed; current check runs for PR #617 were queried on its exact head.
- [x] Same-repository PR secret-exposure risk was added as a hard credential-separation constraint.
- [ ] Independent App identity binding and same-name/different-producer behavior have not been configured or adversarially tested.
- [ ] A secretless trusted-runner callback to an out-of-repository App publisher has not been designed/tested end-to-end.
- [ ] TOCTOU, fork-specific, stale-result, and merge-queue tests have not been run.
- [ ] The exact `pull_request_target` event policy remains unknown.

## 21. Stage 2 evidence record — 2026-12-08

### Evidence method and scope

- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt` (public repository).
- Target branch: `main`.
- Read path: authenticated GitHub CLI in the interactive Windows user session `DESKTOP-28HGRFT\\Mohammad`; SentinelX runs as `SYSTEM` in Session 0 and does not share the user's GitHub CLI credential store.
- All repository and settings calls in this record were GET/read-only. No branch protection, ruleset, Actions setting, workflow, secret, PR state, branch ref, or deployment was changed.
- GitHub REST API results were cross-checked against the workflow files at the exact PR #617 head.

### GHV-01 — Repository governance: VERIFIED

- The repository default branch is `main`.
- `GET /repos/{owner}/{repo}/rulesets?includes_parents=true` returned one applicable repository ruleset: ID `26740429`, name `main`, enforcement `active`, matching `refs/heads/main`.
- Ruleset rules: `deletion`, `non_fast_forward`, and `pull_request`. Its pull-request parameters specify zero required approving reviews, stale-review dismissal on push, required review-thread resolution, and no bypass actors. The API reports `current_user_can_bypass: never`.
- Branch Protection reports administrator enforcement enabled, force pushes disabled, branch deletion disabled, and required conversation resolution enabled.
- The dedicated Branch Protection subresource `GET /branches/main/protection/required_status_checks` returned HTTP 404 with `Required status checks not enabled`. No required-status-check rule appears in ruleset ID `26740429`.
- The dedicated Branch Protection subresource `GET /branches/main/protection/required_pull_request_reviews` returned `required_approving_review_count: 1`, `dismiss_stale_reviews: false`, `require_code_owner_reviews: false`, and `require_last_push_approval: false`. The aggregate protection response omitted this nested object; the dedicated subresource is retained as the evidence for its value.
- Therefore, the observed governance requires a pull request, one Branch Protection approval, and conversation resolution, but does not require any status check to pass before merging. The zero-review Ruleset parameter and one-review Branch Protection subresource are recorded separately and are not treated as cancelling each other.

### GHV-02 — Workflow provenance and event semantics: VERIFIED

- At exact PR #617 head `9aaee5da026d3155ba857549fd9323db2412add4`, `.github/workflows/secret-history-scan.yml` has blob SHA `1540b07050822ab0f23edd565deb88d6a59ad048`; it subscribes to `pull_request`, `push` on `main`, and a weekly schedule.
- The workflow uses the default checkout ref and then runs test modules and Python scripts from the checked-out repository tree. Its actions are pinned to full commit SHAs, but this does not change the provenance of the workflow file or the checked-out scripts.
- GitHub documents that `pull_request` uses the PR merge branch for `GITHUB_REF` and the merge-branch commit for `GITHUB_SHA`. The actual PR #616 run `47923735040` executed the changed PR-controlled workflow revision, providing direct repository evidence of the self-modifying control boundary.
- The workflow currently declares `permissions: contents: read`, passes `GITHUB_TOKEN` to Gitleaks, and disables Gitleaks comments and artifact upload. These facts do not make the workflow definition immutable.

### GHV-03 — Check identity and merge enforcement: PARTIAL / BLOCKED

- Main has no required status checks in the dedicated Branch Protection endpoint or the inspected active Ruleset. Current Gitleaks success is therefore evidence of execution on a SHA, not an enforced merge prerequisite.
- PR #617 is currently open and Draft at head `9aaee5da026d3155ba857549fd9323db2412add4`. Its exact-head Check Runs include a successful `Gitleaks PR diff and all fetched refs` check and two successful `allowlist-integrity` runs. The two integrity runs correspond to the workflow's `push` and `pull_request` triggers.
- The inspected Gitleaks checks are published by the GitHub Actions App. GitHub supports binding a required status check to an expected App ID, but binding to the shared GitHub Actions App alone does not distinguish a trusted Base workflow from another PR-controlled workflow that also runs under GitHub Actions.
- No independent App has been registered or installed, no required check has been configured, and no controlled same-name/different-producer spoof test has been executed. GHV-03 is therefore not complete.

### GHV-04 — Fork and permission semantics: PARTIAL

- Repository Actions permissions: enabled; `allowed_actions: all`; `sha_pinning_required: false`.
- Default workflow permissions: `read`; `can_approve_pull_request_reviews: false`.
- Fork PR approval policy: `first_time_contributors`.
- The two inspected Gitleaks workflow files declare `permissions: contents: read`; the full-history workflow passes `GITHUB_TOKEN` to Gitleaks. These are current workflow declarations, while the repository-level `read` value is a default and is not treated as a proven upper bound for all possible workflow declarations.
- PRs #613, #616, and #617 are same-repository PRs. No fork-originated test was run. The repository event-policy behavior for `pull_request_target` was not exposed by the attempted repository API route and remains UNKNOWN.
- **Critical credential boundary:** GitHub documents that a `pull_request` workflow from a branch within the same repository can attempt to steal repository secrets or use the job's `GITHUB_TOKEN`. Therefore, a GitHub App private key or other long-lived publisher credential MUST NOT be stored as a repository Actions secret and made available to PR-controlled workflows. This is a prospective architecture constraint; no App private key is currently stored or exposed by the Gitleaks workflow reviewed here.
- Any proposed App publisher must keep its private key outside the PR workflow trust boundary (for example, in a separately secured webhook/control-plane service). The scanner runner must not receive the App private key or a reusable publisher token.
- Cloudflare Workers Free is a possible control-plane candidate: its published limits are 100,000 requests/day and 10 ms CPU per request, and Workers Secrets are intended for sensitive values. This makes it a possible webhook verifier/credential holder, not a demonstrated full-history scanning runtime. No Cloudflare account, payment, deployment, or card requirement was tested.

### GHV-05 — Event lifecycle and race behavior: PARTIAL

- Refreshed PR metadata:
  - #613: open, Draft, head `7e9f5d0db30dd32255bbe5afc58fb87548880ed3`, base `main`.
  - #616: open, Draft, head `954ee26097d115cd079ffdfa2677a28d42035122`, base PR #613's branch.
  - #617: open, Draft, head `9aaee5da026d3155ba857549fd9323db2412add4`, base PR #616's branch.
- All three remain unmerged. PR #617's Gitleaks and allowlist-integrity checks were queried against its exact current head SHA and were successful.
- No update-after-success/before-merge TOCTOU test, stale-result acceptance test, cancellation race, duplicate-delivery replay, or ambiguous-publication recovery test was run.

### GHV-06 — Merge Queue capability: UNKNOWN / NOT OBSERVED

- The inspected active Ruleset contains no merge-queue rule.
- Neither `.github/workflows/secret-history-scan.yml` nor `.github/workflows/gitleaks-allowlist-integrity.yml` declares a `merge_group` trigger.
- Merge Queue plan availability and any separate enablement state were not proven. If Merge Queue is later adopted as a gate, its candidate checks must be triggered and validated on `merge_group` SHAs.

### GHV-07 — Preliminary architecture assessment: FINAL SELECTION DEFERRED

| Option | Evidence-based assessment | Current disposition |
|---|---|---|
| A — trusted GitHub Actions orchestrator | PR-controlled `pull_request` workflow provenance is not a trust anchor. A Base-anchored workflow is viable for trusted orchestration, but the shared GitHub Actions App identity is insufficient as the sole independent Check publisher. | Conditional; not sufficient alone |
| B — independent GitHub App evaluator/publisher | Can provide a distinct App identity and a separately bindable Check Run. The GitHub API supports expected-source/App binding, but App installation, least-privilege permissions, exact-SHA lifecycle, and spoof tests remain unverified. | Leading primary candidate; not selected |
| C — protected integration gate / Merge Queue | Can revalidate the merge candidate and reduce integration races, but it does not establish evaluator trust by itself. Queue availability and merge-group behavior remain unverified. | Complementary candidate; not selected |

The provisional direction is B as the independent merge-gate identity, with A available as a protected orchestration mechanism and C considered as a later integration layer. This is not a final architecture decision and does not authorize implementation.

### Primary evidence and official references

- Repository governance API: `GET /repos/{owner}/{repo}/rulesets?includes_parents=true`, `GET /repos/{owner}/{repo}/rulesets/26740429`, `GET /repos/{owner}/{repo}/branches/main/protection`, and its `required_status_checks` and `required_pull_request_reviews` subresources.
- Actions settings API: `GET /repos/{owner}/{repo}/actions/permissions`, `.../actions/permissions/workflow`, and `.../actions/permissions/fork-pr-contributor-approval`.
- PR metadata and current checks: `GET /repos/{owner}/{repo}/pulls/{613,616,617}` and `GET /repos/{owner}/{repo}/commits/9aaee5da026d3155ba857549fd9323db2412add4/check-runs`.
- GitHub documentation: [Branch protection and required status checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches), [Branch-protection REST API](https://docs.github.com/en/rest/branches/branch-protection), [Actions permissions REST API](https://docs.github.com/en/rest/actions/permissions), [pull_request event semantics](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), [compromised runner and same-repository secret exposure](https://docs.github.com/en/actions/concepts/security/compromised-runners), [secure use of pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target), [Checks API and GitHub App-only Check Run writes](https://docs.github.com/en/rest/checks/runs), and [Merge Queue / merge_group checks](https://docs.github.com/en/enterprise-cloud@latest/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).
- Cloudflare documentation: [Workers Free and Paid pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), and [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## 22. Hostile design refinement — independent App dispatch and trusted-runner boundary

### 22.1 Candidate flow

The leading candidate is a hybrid of B + a narrowly scoped, protected GitHub Actions runner. It is a design candidate only; it is not approved for implementation.

1. **Receive the PR webhook at the independent App control plane.** Verify `X-Hub-Signature-256`, event type, installation identity, immutable repository ID, PR number, action, and delivery ID. Deduplicate deliveries and maintain monotonic per-PR evaluation state.
2. **Create an App-owned Check Run on the exact PR head SHA.** The App creates a named pending/in-progress Check Run and stores its returned ID, expected `head_sha`, base SHA, PR number, delivery ID, and a high-entropy one-use evaluation ID. The Check is owned by the independent GitHub App, not by GitHub Actions.
3. **Dispatch a trusted workflow on `main`.** The App invokes the `workflow_dispatch` endpoint with `ref=main` and only non-secret inputs: immutable repository ID, PR number, exact head SHA, base SHA, and evaluation ID. GitHub requires the workflow file to exist on the default branch; the dispatch API requires the App installation token to have `Actions: write`. The control plane records the returned workflow run ID and binds it to the evaluation record.
4. **Acquire PR Git objects as data, not code.** The workflow runs from protected `main`, uses trusted scripts and pinned tools from that revision, and fetches only the exact requested PR objects into an isolated repository. It must not checkout the PR working tree for execution, run PR scripts, load its actions, execute its hooks/filters, resolve submodules, run LFS hooks, or trust PR-generated artifacts.
5. **Keep the scanner runner unprivileged.** The scan job receives only the minimum read access needed to acquire the commit data. It receives no GitHub App private key, installation token, repository publisher secret, deployment credential, or OIDC `id-token: write` permission.
6. **Separate result publication from scan execution.** The external App control plane validates the dispatch identity and exact run/PR/SHA binding before publishing the final App-owned Check Run. The OIDC token, if used, must be requested only by a protected publisher/attestation component that never parses PR Git objects and never executes scanner code.
7. **Revalidate the live PR state immediately before publication.** Query GitHub for the current PR head and base, verify they still match the evaluation record, and reject or cancel stale results. A new synchronize/base-update event invalidates prior in-flight evaluations for the PR.

### 22.2 Trust and credential contract

- The GitHub App private key is held only by the independent control plane's encrypted secret store. It is never stored in repository Actions secrets and is never passed to any workflow job.
- The App's installation token is minted just in time and held only in the control plane. Candidate minimum repository permissions are `Checks: write`, `Actions: write`, `Pull requests: read`, and `Contents: read`; actual minimum permissions must be reduced by endpoint-level testing before installation.
- `Actions: write` is needed for the workflow-dispatch API. `Checks: write` is needed to create/update the independent Check Run. Both are privileged write permissions, so they must remain outside runner jobs and be scoped to this repository installation only.
- The trusted workflow dispatch is pinned to `main`; it must reject any input `ref` or source ref other than the protected default branch. The workflow identity must be bound to the exact workflow path and trusted workflow SHA, not merely to a mutable workflow display name.
- OIDC can establish the identity and run context of a workflow. Relevant GitHub claims include `repository_id`, `repository_owner_id`, `event_name`, `ref`, `workflow_ref`, `workflow_sha`, `run_id`, and `run_attempt`. The control plane must validate issuer, audience, signature, expiry, repository identity, event, ref, workflow path, approved workflow SHA, and the previously recorded run ID.
- An OIDC token proves which workflow/job requested it; it does **not** prove that an arbitrary scan report is true, complete, or unmodified. It is not a scanner attestation by itself.
- The scanner job must not receive `id-token: write`. A separate publisher job receiving OIDC must not accept a raw artifact or output from the scan job as authoritative without an independently verifiable integrity/attestation mechanism. An attacker who compromises the scanner runner could otherwise fabricate a PASS report for the publisher.
- The result channel needs an explicit proof contract: bind one-use evaluation ID, repository ID, PR number, head SHA, base SHA, workflow run ID/attempt, scanner binary digest, policy/config digest, coverage counts, final result, and immutable evidence digest. Reject replay, duplicate completion, cross-PR substitution, and partial coverage.
- No `PASS` is published when the scan is incomplete, the scan worker is untrusted, evidence is malformed, the PR state changes, the scanner or policy digest differs, or the attestation cannot be independently validated.

### 22.3 Trigger alternatives

| Trigger model | Benefits | Hostile-review disposition |
|---|---|---|
| App webhook → `workflow_dispatch` with `ref=main` | Direct App ownership of event receipt, exact PR snapshot, evaluation ID, dispatch run ID, and Check publication. It does not depend on an untrusted PR workflow finishing or supplying an artifact. | Preferred candidate for the next design proof; requires App `Actions: write` and OIDC/attestation proof. |
| Unprivileged `pull_request` workflow → trusted `workflow_run` on default branch | GitHub runs the downstream workflow from the default branch, and it can access secrets/write tokens even when the upstream run cannot. It can use the upstream completion only as a signal. | Secondary candidate only. Never download or execute upstream artifacts, caches, scripts, or PR content in the privileged workflow. An upstream PR author may suppress or alter the signal; missing trusted Check must fail closed. |
| `pull_request_target` | Workflow definition comes from the base context. | Not selected as a default pattern: it has elevated base-repository authority. Never checkout or execute PR-controlled content or artifacts in that privileged job. |
| PR-controlled `pull_request` workflow publishes its own gate | Easy to implement and already present. | Rejected as the trusted authority because its workflow definition and orchestration are PR-controlled. |

GitHub's event documentation states that `workflow_dispatch` runs only when the workflow file exists on the default branch; the dispatch API accepts an explicit ref and returns a workflow run ID. The `workflow_run` event likewise uses the default branch workflow revision, but grants the downstream workflow access to secrets and write tokens and warns against running untrusted code. These semantics must be tested on a disposable branch before any production change.

### 22.4 Result-integrity blocker — mandatory P0

The split between an unprivileged scanner job and an OIDC-enabled publisher job is necessary but not sufficient. A compromised scanner job may forge a success artifact or job output. A publisher that merely observes a green job or downloads a JSON report could therefore publish a false PASS.

Before this architecture can be selected, one of the following must be demonstrated:

- A hardened, independently isolated scan supervisor that runs the scanner against untrusted Git objects but controls the result channel and signs/attests the output without exposing the signing credential to the scanner process; or
- An equivalent independent verification mechanism that allows the publisher to establish scanner execution, exact object coverage, and result integrity without trusting PR-controlled artifacts or unverified job outputs.

The selected mechanism must be tested against a hostile scanner fixture that attempts to:
- forge a PASS after an induced scanner failure;
- alter the reported SHA, base, policy digest, or coverage counts;
- inject output/artifact paths or overwrite result files;
- obtain or exfiltrate OIDC or App credentials;
- replay a previous successful result against a newer PR head;
- report success after truncating Git history or skipping a required object range.

Until these tests pass, the architecture remains BLOCKED at P0. A separate publisher job does not, by itself, solve compromised-scanner result authenticity.

### 22.5 Cloudflare Worker feasibility gate

Cloudflare Workers Free is a possible webhook/control-plane host, not a full-history scanner runtime. Current published Free limits include 100,000 requests/day and 10 ms CPU time per HTTP request. Cloudflare supports Worker Secrets bindings, but this does not prove that the complete webhook verification, GitHub App JWT signing/token minting, OIDC verification, durable replay state, and publication flow fits the Free CPU/request/storage envelope. Measure the exact implementation in a disposable account before selecting it; do not assume there is no payment-card or regional/onboarding restriction.

The 10 ms CPU budget applies to CPU execution, not time waiting on network requests. Even so, cryptographic operations and JWT processing must be benchmarked with realistic key sizes and worst-case webhook payloads. If the free tier cannot meet the measured requirements without weakening validation, reject this hosting option rather than silently relaxing controls.

### 22.6 New hostile and positive test requirements

| Test ID | Test | Required outcome |
|---|---|---|
| AT-021 | Forged webhook signature | Reject; no dispatch and no Check PASS |
| AT-022 | Duplicate webhook delivery ID | Idempotent; no duplicate evaluation or Check |
| AT-023 | Wrong repository/installation ID | Reject before dispatch |
| AT-024 | Dispatch ref is not `main` | Reject; no trusted evaluation |
| AT-025 | Wrong workflow path, workflow SHA, event, audience, or run ID in OIDC token | Reject callback |
| AT-026 | Scanner job attempts to request OIDC or read App key | Permission denied; no credential available |
| AT-027 | Scanner forges a PASS artifact/output after failing | Publisher rejects; no PASS Check |
| AT-028 | Scanner output substitutes PR number, head SHA, base SHA, or policy digest | Reject |
| AT-029 | Old result returns after PR synchronize | Cancel/stale; never satisfies current head |
| AT-030 | Duplicate or replayed final callback | Idempotent reject or return prior terminal result |
| AT-031 | Partial Git-object inventory or missing reachable range | INCOMPLETE/UNKNOWN; never PASS |
| AT-032 | Worker exceeds Free CPU/resource budget | Fail closed; do not bypass verification |
| AT-033 | Positive exact-head scan with verified independent attestation | Publish App-owned PASS on that exact head SHA only |

### 22.7 Updated disposition

- B2 — separate Controller repository + scheduled poller + isolated scanner lanes + independent App publisher — is the leading concrete variant of Architecture B, not a selected or authorized implementation.
- A protected Actions workflow may orchestrate scanner jobs, but scanner jobs receive no App key, publisher token or OIDC permission.
- The Controller poller may dispatch the scanner through workflow_dispatch using Controller-scoped GITHUB_TOKEN with Actions write. Record the returned run ID and verify this behavior in a disposable Controller repository.
- App check publication uses checks:write. Expected-source selection in Rulesets separately requires statuses:write and a recent check associated with the required rule; validate both permissions and the producer binding in a disposable repository.
- Controller write/admin membership and fork-head Check association are new P0 blockers. Do not expose the App key to untrusted Controller writers; do not assume an App Check on a fork head associates with the base PR.
- B2 must treat fork PRs as UNSUPPORTED/UNKNOWN unless exact-head Check association and expected-source enforcement are proven. The current #613/#616/#617 stack is same-repository, so this does not change the recorded scope of those PRs.
- Independent Scanner A/B plus the inventory verifier reduce one-lane compromise risk, but they do not prove semantic correctness or remove common-mode trust in GitHub runners and job-result reporting.
- The source repository currently has no Required Status Checks configured. Any later required-check change remains a separately authorized governance action.
- P0 result authenticity, expected-source binding, exact-SHA freshness and fork behavior block implementation.
- No Controller repository, App, key, secret, source ruleset, PR, merge or deployment is authorized by this design refinement.

## 23. B2 architecture decision addendum — 2026-12-08

The detailed B2 specification is recorded separately at:
`docs/specs/2026-12-08-gitleaks-controller-b2-atomic-design.md`.

### 23.1 Confirmed platform assumptions

- Standard GitHub-hosted runners are free for public repositories.
- Scheduled workflows run on the default branch; the shortest supported interval is five minutes, not an SLA. Public schedules can be disabled after 60 days without repository activity.
- workflow_dispatch requires Actions write and the workflow file must exist on the default branch. workflow_dispatch is an exception to GITHUB_TOKEN's ordinary workflow-trigger suppression.
- Creating an App-owned Check Run requires Checks write. Ruleset expected-source guidance separately requires statuses write and a recent check associated with the required rule.
- Users with write access to the Controller repository can access its Actions secrets.
- GitHub Checks API fork association must not be assumed for a base-repository App publishing on a fork head.

### 23.2 Mandatory B2 gates

1. Restrict and inventory Controller write/admin access before placing the App key in Actions secrets.
2. Keep the App key and installation token outside all scanner/inventory jobs.
3. Prove Controller GITHUB_TOKEN dispatch, exact workflow run ID, attempt and job reconciliation in a disposable Controller repository.
4. Prove App Check publication and expected-source enforcement, including same-name/different-App spoof rejection.
5. Prove exact fork-head Check association; otherwise explicitly keep fork PRs unsupported and blocking.
6. Demonstrate two materially different scanner engines, independent object coverage and forged-PASS resistance when one lane is compromised.
7. Revalidate exact head/base and all digests immediately before terminal publication.

### 23.3 Traceability and scope

- B2 requirements: B2-INV-001 through B2-INV-012.
- B2 hostile tests: B2-AT-001 through B2-AT-046.
- The B2 design file is documentation only. Its creation does not create a Controller repository, App, credential, workflow or required Check.
- The source repository remains unchanged; no workflow, Branch Protection, Ruleset, PR, merge or deployment action was performed.
- Final architecture decision remains DEFERRED; implementation remains NOT AUTHORIZED.

## 24. Post-B2 exact-SHA refresh — 2026-12-08

A read-only refresh was performed after the B2 specification was added. This section records the refreshed source state; it does not change or authorize source repository configuration.

### 24.1 Main and PR metadata

- Source main remains at SHA `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`.
- PR #613: open, Draft, unmerged; head `7e9f5d0db30dd32255bbe5afc58fb87548880ed3`; base `main`; mergeable true; mergeable_state `clean`.
- PR #616: open, Draft, unmerged; head `954ee26097d115cd079ffdfa2677a28d42035122`; base PR #613 branch; mergeable true; mergeable_state `unstable`.
- PR #617: open, Draft, unmerged; head `9aaee5da026d3155ba857549fd9323db2412add4`; base PR #616 branch; mergeable true; mergeable_state `clean`.

### 24.2 Exact-head Check Runs

| PR | Head SHA | Check Runs observed | Conclusions |
|---|---|---:|---|
| #613 | `7e9f5d0db30dd32255bbe5afc58fb87548880ed3` | 5 | 5 success |
| #616 | `954ee26097d115cd079ffdfa2677a28d42035122` | 4 | Gitleaks failure; Gitar and both allowlist-integrity runs success |
| #617 | `9aaee5da026d3155ba857549fd9323db2412add4` | 5 | 5 success |

Every returned Check Run was bound to the exact PR head SHA queried.

The two allowlist-integrity Check Runs on each head are separate completed runs under the same name. The current workflow file has both push and pull_request triggers, consistent with duplicate same-name entries; this does not create an independent publisher identity.

### 24.3 Interpretation and stop conditions

- PR #616's own Gitleaks Check remains failed on its own head SHA. PR #617's green checks are evidence for the descendant SHA only and must not be retroactively applied to #616's head.
- PR #613, #616 and #617 remain Draft and unmerged. This read-only refresh does not recommend merging any member of the stack.
- The active source Ruleset and Branch Protection still have no required status checks enabled, according to the prior live Stage 2 endpoint evidence. No setting was changed during this refresh.
- The B2 Controller design does not alter this current state. Its App-owned Check is not implemented or configured as a required check.
- Before any future merge/integration decision, refresh all three head/base SHAs and all relevant Check Runs again, inspect the complete cumulative diff, and resolve the #616 failure at the intended merge sequence.
- No workflow, branch, PR, Ruleset, Branch Protection, Actions permission, secret, App, merge or deployment was modified by this refresh.
