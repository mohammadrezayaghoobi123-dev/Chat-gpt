# Trusted Security Gate A+B Design

- Status: Proposed design; implementation not authorized by this document alone
- Date: 2026-12-09
- Scope: Independent, fail-closed security verification for pull requests
- Target repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Design branch: `docs/trusted-security-gate-ab-design-20261209`
- Baseline: `main` at `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b`

## 1. Executive decision

Adopt a two-plane architecture:

- **A — Trusted Scan Engine:** a separately controlled repository and execution environment that obtains pull-request Git data as untrusted input and runs only pinned, trusted scanning code and policy.
- **B — Independent Trust Authority:** a separately deployed GitHub App service that authenticates events, independently re-reads GitHub state, validates A's provenance and evidence, and is the sole publisher of the authoritative Check Run on the exact pull-request head SHA.

A and B must not share a single mutable trust root. A does not possess the authority to publish the authoritative required check. B does not execute pull-request code or trust a PR-authored workflow, script, artifact, or status as proof.

This design is intentionally compatible with a future stronger B implementation (separate hosting, isolated signing key, external audit log) without changing the A evidence contract.

## 2. Problem statement and observed baseline

The current Full History Secret Scan workflow in the target repository is present on `main` and on the PR branches, and its job executes scripts from the checkout. The PR can therefore modify the workflow and the scripts whose result it reports. A successful run demonstrates that the checked-out workflow completed on a particular SHA; by itself it does not demonstrate that the workflow definition or policy was independently protected from that PR.

The existing scanner and allowlist-necessity work contains meaningful controls (pinned action references, complete-history checks, full-coordinate manifests, and fail-closed matrix tests). Those controls remain valuable, but they do not close the workflow trust boundary.

Repository inspection also found:
- The visible ruleset query showed a ruleset applying to `main`; it did not establish enforcement on the feature-branch base used by the current PR chain.
- Branch-protection inspection returned HTTP 403. Therefore required-check enforcement is **UNKNOWN**, not absent and not verified.
- Current PRs #619, #622, #623, #624, #625 and #627 are to remain open and Draft during this design stage.

No claim is made here that a GitHub App, external service, repository, secret, or hosting environment already exists.

## 3. Goals

1. Run security scanning from code and policy outside the pull request's control.
2. Treat every PR file, Git object, configuration candidate, workflow run, and artifact as untrusted input until validated.
3. Bind every authoritative result to the repository ID, PR number, exact head SHA, base SHA, scan policy digest, and trusted engine identity.
4. Keep the GitHub App installation permissions minimal and separate scan execution from check publication.
5. Fail closed on missing, stale, malformed, incomplete, unauthenticated, replayed, or mismatched evidence.
6. Preserve current scanner coverage, including full-history refs, merge-resolution coverage, allowlist integrity, and necessity-matrix proof.
7. Make every implementation increment independently testable, reviewable, traceable, and reversible.
8. Keep the design compatible with a separately hosted verifier and independently protected append-only audit evidence.

## 4. Non-goals and explicit prohibitions

- No merge, auto-merge, deploy, production/staging change, or change to `main` as part of this design.
- No creation or rotation of GitHub App credentials, private keys, webhook secrets, or repository secrets in this design phase.
- No execution of PR-supplied scripts, workflows, GitHub Actions, build steps, package lifecycle hooks, tests, or binaries.
- No use of `pull_request_target` to check out or execute PR content.
- No use of PR-controlled workflow files as the source of the trusted scanner.
- No acceptance of a green PR-owned status check as the authoritative security decision.
- No broad Gitleaks allowlist suppression or automatic allowlist retirement.
- No fallback from missing evidence to PASS.
- No reliance on a branch name alone as an identity; immutable object IDs and repository IDs are required.

## 5. Trust boundaries and components

### 5.1 A — Trusted Scan Engine

A resides in a dedicated security-engine repository (name and ownership to be decided before implementation). Its default branch and release artifacts are protected independently from the target repository's PR authors.

Responsibilities:
- Accept a narrowly scoped scan request initiated by B.
- Validate the request schema and target repository identity.
- Fetch the requested repository and exact Git object IDs as data.
- Never check out PR code into an executable workspace or invoke commands from the target repository.
- Run a pinned scanner binary and trusted scanner orchestration/policy code.
- Parse PR-provided configuration only as data under a strict schema and compare it with a trusted baseline.
- Produce a versioned evidence manifest and machine-readable summary.
- Publish evidence with verifiable workflow provenance/attestation.
- Return a terminal outcome: `PASS`, `FAIL`, or `UNKNOWN`.

A must not have `checks:write`, `contents:write`, `pull_requests:write`, `administration:write`, or permission to alter target repository rulesets. Prefer read-only target-repository access. A's workflow token must be read-only except for the minimum permission needed to publish an attested artifact in the engine repository.

### 5.2 B — Independent Trust Authority

B is a separately deployed GitHub App and webhook-driven service. Its source, deployment identity, signing material, and operational permissions are controlled independently of A and the target repository's PR branches.

Responsibilities:
- Verify webhook HMAC using constant-time comparison.
- Persist and deduplicate GitHub delivery IDs; reject replayed deliveries.
- Retrieve PR and repository state directly from GitHub rather than trusting event payload fields alone.
- Authorize only configured repository IDs and event types.
- Dispatch A using an authenticated, narrowly scoped request.
- Retrieve A's run metadata and evidence using immutable run/artifact identifiers.
- Verify artifact provenance, expected workflow identity, engine repository, workflow revision, scanner digest, policy digest, schema, and evidence digest.
- Independently recompute the expected PR identity and compare the current head/base SHAs before and immediately before publishing a Check Run.
- Be the sole component allowed to create/update the authoritative Check Run.
- Record every decision and transition with a correlation ID and immutable identifiers.

B must not execute PR content, run scanner scripts from the target repository, or use A's self-reported conclusion as the sole basis for PASS.

### 5.3 Target repository

The target repository is a source of untrusted Git data and PR metadata. PR content may include malicious workflow definitions, scripts, configuration, symlinks, submodules, crafted Git trees, oversized objects, malformed encodings, and hostile filenames.

The target repository must not be able to change A's trusted workflow or B's deployed service by editing a PR.

### 5.4 Evidence and artifact transport

Evidence is data, not executable content. B must:
- Verify cryptographic provenance/attestation against the expected trusted workflow identity.
- Verify the artifact digest and schema before parsing.
- Enforce size, count, nesting, and time limits.
- Reject path traversal, duplicate JSON keys, unknown critical fields, invalid encodings, and ambiguous representations.
- Never extract or execute arbitrary artifact files.
- Keep secret-bearing raw scanner output out of PR comments and public logs.

If the chosen artifact/attestation mechanism cannot provide a verifiable binding to the expected engine repository, workflow path, workflow revision, and run identity, implementation must stop at UNKNOWN until a stronger provenance mechanism is selected.

## 6. End-to-end protocol

1. GitHub sends a PR event to B.
2. B verifies the webhook signature, delivery ID, repository ID, event action, and allowed installation.
3. B fetches the PR from GitHub and records `repository_id`, PR number, `head.sha`, `base.sha`, and the PR state.
4. B creates a scan-request record with a random correlation ID, nonce, creation time, expiry, and idempotency key.
5. B dispatches A through an authenticated, narrowly scoped mechanism. The request contains identifiers and expected SHAs, not executable instructions.
6. A validates the request, fetches the exact commit and required refs, and records the observed object IDs. Fetching must not run hooks or checkout filters supplied by the target repository.
7. A runs only trusted, pinned scanner code and trusted policy. PR configuration is parsed as inert data and validated against a trusted baseline.
8. A produces the evidence manifest, summary, scanner/policy digests, coverage inventory, and provenance attestation.
9. B receives a completion signal or polls the known run ID. It does not accept a run selected only by PR number or branch name.
10. B independently fetches the PR and repository again. It verifies that the PR remains open and that repository ID, PR number, head SHA, and base SHA still match the request.
11. B verifies A's provenance, workflow identity, immutable run ID, artifact digest, manifest schema, scanner digest, policy digest, scan coverage, and terminal result.
12. B re-reads the PR head immediately before Check publication. Any change invalidates the result and causes a stale/UNKNOWN conclusion; a new head requires a new scan.
13. B creates or updates the authoritative Check Run on the exact `head_sha`, with a stable check name and the GitHub App identity as publisher.
14. The check is required by repository ruleset/branch protection on every protected target branch where this gate is expected to block merging.

## 7. Identity and evidence contract

All fields are mandatory unless explicitly marked optional. Unknown critical fields or duplicate keys are rejected.

### 7.1 Request identity

- `schema_version`
- `correlation_id`
- `request_nonce`
- `issued_at` and `expires_at`
- `repository_id` (numeric immutable GitHub repository ID)
- `repository_full_name` (display/consistency field only)
- `pull_request_number`
- `head_sha` (full object ID; validate repository object format)
- `base_sha`
- `event_delivery_id`
- `policy_id` and `policy_digest`
- `engine_repository_id`
- `engine_workflow_id` and `engine_workflow_revision`

### 7.2 Evidence manifest

- `schema_version`
- `correlation_id`
- `repository_id`
- `pull_request_number`
- `head_sha` and `base_sha`
- `engine_repository_id`
- `engine_workflow_id`, `engine_workflow_revision`, and `engine_run_id`
- `scanner_name`, `scanner_version`, and `scanner_binary_sha256`
- `policy_id`, `policy_version`, and `policy_digest`
- `target_object_format`
- `observed_refs_digest` and ref/commit inventory counts
- `scan_scope` and explicit exclusions (must be empty unless approved policy allows them)
- `baseline_scan_result`
- `merge_resolution_scan_result`
- `allowlist_integrity_result`
- `necessity_matrix_result` (when required by the policy)
- `findings_digest` and finding count
- `coverage_digest`, eligible/covered/unscanned counts
- `started_at`, `completed_at`
- `result`: `PASS`, `FAIL`, or `UNKNOWN`
- `artifact_digest` and provenance/attestation reference

The manifest contains no secret values. Findings shown to the PR must be redacted and bounded. Raw scanner output remains restricted to the ephemeral runner or protected evidence storage.

### 7.3 PASS invariants

B may publish PASS only when all conditions hold:
1. Webhook and installation are authentic and authorized.
2. Request is current, unique, and unexpired.
3. Repository ID and PR number match independently fetched GitHub state.
4. Head and base SHAs match at dispatch, verification, and immediately before publication.
5. A's workflow and revision are on B's explicit trust allowlist.
6. Attestation verifies against the expected engine repository/workflow identity.
7. Scanner binary digest and policy digest match approved values.
8. Evidence schema and all digests verify.
9. Required scan phases completed and coverage is complete.
10. No disallowed finding or policy violation exists.
11. No unapproved exclusions, missing refs, unsupported merge cases, or unscanned eligible objects exist.
12. B has successfully published the check on the exact head SHA.

Any missing or unverifiable invariant prevents PASS.

## 8. State machine

- `RECEIVED`: event received but not yet trusted.
- `AUTHENTICATED`: signature, delivery ID, installation, and repository authorization verified.
- `IDENTITY_BOUND`: current PR identity and immutable SHAs recorded.
- `DISPATCHED`: unique scan request accepted by A.
- `SCANNING`: A is running trusted scanning code.
- `EVIDENCE_READY`: A produced evidence and provenance.
- `VERIFYING`: B is independently validating identity, provenance, coverage, and digests.
- `PASS`: every PASS invariant satisfied and Check Run published.
- `FAIL`: a verified finding or policy violation exists.
- `UNKNOWN`: missing, incomplete, invalid, unavailable, or unverifiable evidence.
- `STALE`: PR head/base changed, PR closed, or evidence belongs to a superseded request.

Terminal outcomes are immutable per correlation ID. A new head or a new policy version requires a new request. `FAIL`, `UNKNOWN`, and `STALE` must not be converted to PASS by retrying the same evidence.

## 9. GitHub permission model

### B GitHub App (target repository installation)
Initial required permissions to validate during implementation:
- Metadata: read (GitHub-provided baseline permission).
- Pull requests: read.
- Checks: write (only B publishes authoritative Check Runs).
- Contents: read only if required for independent Git object/metadata verification; otherwise omit.

Explicitly excluded:
- Contents write, Actions write, Administration write, Secrets write, Deployments write, and any permission not justified by a concrete operation.

### A
- Target repository: contents read only, if needed to fetch Git objects.
- Engine repository: contents/actions/artifacts permissions only to the minimum extent required by the selected dispatch and attestation design.
- No target-repository check publication permission.
- No ruleset or branch-protection administration permission.

Actual permissions must be validated against the exact GitHub API operations before installation. If an operation requires broader access than specified, stop and revise the design rather than silently expanding permissions.

## 10. Ruleset and required-check enforcement

- The authoritative check name must be stable and owned by B's GitHub App.
- Required-check configuration must pin the expected App/source where GitHub supports that constraint.
- Enforcement must cover each branch intended to be protected, including feature-branch bases used by stacked PRs.
- A ruleset that covers only `main` does not prove protection for a feature-branch base.
- Read access failure (including HTTP 403) means UNKNOWN.
- Before enabling enforcement, verify the effective ruleset/branch-protection result for each target branch and test with a deliberately missing or wrong-source check.
- Do not remove or weaken existing required checks while introducing this gate.

## 11. Threat model and hostile cases

| Threat | Required defense | Expected outcome |
|---|---|---|
| PR edits its own scanner workflow | A runs from separate trusted repository | PR workflow cannot satisfy gate |
| PR edits scanner scripts | A executes pinned trusted code only | No PR code execution |
| PR tampers with Gitleaks config | Parse as data; compare to trusted baseline and schema | FAIL/UNKNOWN |
| Fake completion webhook | Verify HMAC and delivery identity | Reject |
| Replayed webhook | Persist delivery IDs and request nonce | Reject/idempotent |
| Artifact substitution | Verify attestation, immutable run identity, digest | UNKNOWN |
| Artifact path traversal or archive bomb | Bounded parser; no arbitrary extraction | UNKNOWN |
| Old SHA result reused | Re-fetch PR and compare exact SHA | STALE |
| Head changes during scan | Re-fetch before publishing | STALE |
| Wrong engine workflow/revision | Explicit provenance allowlist | UNKNOWN |
| Scanner binary replaced | Verify pinned digest | UNKNOWN |
| Missing Git refs or shallow fetch | Complete inventory assertions | UNKNOWN |
| Unsupported merge-resolution object | Explicit inventory and coverage accounting | UNKNOWN |
| Allowlist silently broadened | Trusted baseline and exact-diff validation | FAIL |
| Concurrent runs race | Per-PR/SHA idempotency and compare-and-set state | Only current SHA can publish |
| B service unavailable | No authoritative PASS; check remains pending/fails closed | UNKNOWN |
| A service unavailable | No evidence; retry boundedly | UNKNOWN |
| App token overprivileged | Permission contract and installation audit | Block rollout |
| Required check from wrong App | Ruleset source restriction and negative test | Merge blocked |

## 12. Atomic implementation plan and acceptance gates

Each work item is a separate change with its own tests, evidence, and rollback. No item implies authorization for the next.

### AT-01 — Threat model and trust inventory
Deliverables: data-flow diagram, assets, actors, trust boundaries, attacker capabilities, security assumptions, unresolved risks.
Acceptance: every external input and authority is identified; no undocumented trust edge.

### AT-02 — App/API permission contract
Deliverables: exact endpoint list, required permission matrix, webhook event allowlist, token lifetimes, installation model.
Acceptance: least-privilege API calls are demonstrated; no unexplained write/admin permission.

### AT-03 — A repository bootstrap and trusted workflow
Deliverables: separate engine repository plan, protected default branch, pinned workflow revision, runner isolation model.
Acceptance: adversarial PR changes to the target repository cannot alter A's executable workflow or trusted scripts.

### AT-04 — Safe Git object acquisition
Deliverables: fetch design, ref allowlist, object-format handling, resource limits, symlink/submodule handling.
Acceptance: exact requested SHA is present; no hooks, filters, checkout scripts, or PR commands execute; incomplete object/ref inventory is UNKNOWN.

### AT-05 — Trusted scanner and policy packaging
Deliverables: pinned scanner digest, trusted policy version, configuration parser/schema, baseline comparison.
Acceptance: PR cannot suppress findings by changing workflow, script, config, or allowlist without a separately verified policy transition.

### AT-06 — Evidence manifest and attestation
Deliverables: versioned schema, canonical serialization, digest calculation, provenance verification recipe.
Acceptance: tampered, truncated, duplicated-key, unknown-critical-field, wrong-workflow, and wrong-run evidence is rejected.

### AT-07 — B webhook receiver and request ledger
Deliverables: signature validation, delivery deduplication, nonce/expiry, state store, idempotency.
Acceptance: forged/replayed/out-of-order events cannot dispatch an authorized scan or create PASS.

### AT-08 — Independent evidence verifier
Deliverables: GitHub state re-fetch, provenance checks, manifest validator, coverage invariants, race checks.
Acceptance: B rejects mismatched repository/PR/SHA, stale run, untrusted workflow, invalid digest, incomplete coverage, and policy mismatch.

### AT-09 — Check publisher
Deliverables: stable check name, exact-SHA publication, update semantics, redacted output.
Acceptance: only B's App can create the authoritative check; a changed head never receives a PASS for an old SHA.

### AT-10 — Ruleset enforcement
Deliverables: branch coverage inventory and required-check source configuration.
Acceptance: each protected target branch demonstrably requires B's App check; missing/wrong-source check blocks merge.
Restriction: this step requires separate explicit authorization before changing repository settings.

### AT-11 — Adversarial integration and rollback
Deliverables: automated threat tests, audit evidence, incident/recovery runbook, rollback plan.
Acceptance: all hostile cases in Section 11 have executable tests; rollback removes only the new gate without weakening pre-existing protections.

## 13. Rollout strategy

1. Design and review only; no infrastructure or credential changes.
2. Build A and B in isolated development/test environments with synthetic repositories and synthetic secrets.
3. Run shadow mode on the target repository: produce evidence and a non-required diagnostic result; do not affect merge decisions.
4. Run adversarial tests and verify exact-SHA race behavior.
5. Validate GitHub App permissions and required-check source restrictions.
6. Obtain explicit authorization for App installation, secrets, hosting, and ruleset changes.
7. Enable enforcement on one explicitly selected non-production test branch.
8. Verify negative and positive merge-gating behavior.
9. Expand branch coverage only with separate approval and evidence.
10. Keep existing PRs Draft until the new trust gate is independently proven.

## 14. Rollback and recovery

- Disable dispatch first; do not delete evidence or audit records.
- Stop publishing new authoritative checks.
- Preserve the last known state and correlation IDs.
- Do not convert pending/UNKNOWN checks to PASS during rollback.
- Revert only the new engine/verifier integration and its dedicated ruleset entry, after confirming no pre-existing required check is removed.
- Re-enable only after root cause, hostile regression, and independent verification.
- Rotate exposed credentials if compromise is suspected; credential rotation requires explicit authorization and must not be performed by this design commit.

## 15. Open decisions before implementation

1. Engine repository: new private repository under the same owner or a separately administered security owner.
2. B hosting: managed HTTPS service or self-hosted service with a hardened deployment pipeline.
3. Evidence provenance: GitHub artifact attestations versus an independently signed evidence envelope; selected mechanism must be verifiable by B and bind workflow identity and immutable run.
4. State store: durable database with uniqueness constraints for delivery IDs, request nonces, and PR/SHA correlation IDs.
5. Required-check coverage: exact branch patterns and stacked-PR bases to protect.
6. Policy ownership and update governance: who approves scanner/policy digest changes and how changes are reviewed.

These decisions are implementation blockers, not permission to guess defaults or provision infrastructure.

## 16. Design self-review checklist

- [x] A and B have separate authority and responsibilities.
- [x] A cannot publish the authoritative Check Run.
- [x] B does not execute PR-controlled content.
- [x] PR content is treated as data, not executable code.
- [x] Exact repository ID, PR number, head SHA, and base SHA are bound end-to-end.
- [x] Evidence provenance and digest verification are required.
- [x] PASS requires complete coverage and all invariants.
- [x] UNKNOWN/FAIL/STALE block acceptance.
- [x] Ruleset scope uncertainty is explicit.
- [x] No secrets, App installation, hosting, ruleset, merge, or deploy changes are authorized by this document.
- [ ] Exact GitHub API permission requirements are validated against a test App.
- [ ] Attestation format and trust root are selected and tested.
- [ ] B's deployment and signing-key threat model is reviewed.
- [ ] Branch protection coverage is verified on every intended target branch.
- [ ] Independent human review of this proposed design is complete.

## 17. Approval boundary

This document records the approved direction A+B and the design constraints. It does **not** approve implementation, App creation, credential provisioning, infrastructure deployment, ruleset changes, merge, or production rollout.

After review of this document, the next authorized planning step is to produce a task-by-task implementation plan. Each implementation work item and every privileged operational change remains subject to its own acceptance gate and explicit authorization.
