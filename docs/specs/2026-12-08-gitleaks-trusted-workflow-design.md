# Gitleaks Trusted Workflow Design

- Date: 2026-12-08
- Status: Approved design; implementation not authorized by this document
- Decision: Option A — trusted Base-controlled workflow and policy evaluation
- Scope: Gitleaks full-history scan and necessity-matrix enforcement for the stacked security PR chain (#613, #616, #617)
- Change class: Design documentation only
- Production authorization: NONE
- Merge authorization: NONE

## 1. Problem statement

The current full-history secret-scan workflow is stored in the repository tree that a pull request can modify. A pull request can therefore alter the workflow that produces its own security result. A successful run on a PR head establishes that the workflow content selected for that run executed; it does not, by itself, establish that an immutable or independently governed security control evaluated the PR.

The reviewed workflow declares read-only repository permissions, and no Staging or Production secrets were observed in the workflow inspected during this review. This design finding is separate from any prior secret-exposure finding. The ability to merge an untrusted result depends on repository rulesets and required-check configuration, which have not yet been verified through the available GitHub integration. Do not describe a merge bypass as confirmed until those controls are inspected.

## 2. Security objective

A PR must not be able to modify, suppress, replace, or forge the security control that decides whether that same PR passes the Gitleaks gate.

The trusted control plane must:
1. Be selected from a protected, trusted Base ref rather than the PR head.
2. Pin the exact PR head SHA and Base SHA evaluated.
3. Treat all PR-controlled content as untrusted data.
4. Never execute PR-controlled workflow files, scripts, actions, hooks, build steps, package lifecycle scripts, or configuration-driven commands.
5. Apply a trusted policy validator and a pinned scanner version.
6. Publish a result bound to the exact head SHA and trusted check identity.
7. Fail closed when policy, provenance, SHA identity, or scan completeness cannot be established.

## 3. Decision and alternatives

### Selected: Option A — trusted workflow

Use a workflow whose executable definition and orchestration logic are sourced from a protected Base ref. The workflow retrieves PR objects as data, then runs trusted scanner and validator code against those objects in an isolated environment.

A `pull_request_target` trigger may be used as the event mechanism, but it is not itself a security guarantee. The implementation must prove that the executed workflow and every executable dependency come from the trusted Base ref. It must not check out the PR and then invoke scripts, actions, hooks, or build logic from that checkout.

### Not selected as the first implementation

- Option B — independent GitHub App: potentially stronger separation of authority and check identity, but adds an independently operated service and lifecycle. Reconsider if GitHub cannot reliably bind required checks to the trusted workflow identity.
- Option C — rely on branch protection around the current PR-controlled workflow: insufficient as the primary design because it does not make the workflow definition immutable. Branch protection remains a required secondary control.

## 4. Trust boundaries

### 4.1 Trusted control plane

The following must come from the protected Base ref or another explicitly trusted, immutable source:
- Workflow definition and trigger logic.
- Orchestrator and full-history scan driver.
- Allowlist/necessity-matrix validator.
- Policy schema and immutable baseline manifest.
- Scanner version and checksum.
- Check-result publication logic.
- Any action or reusable workflow used to execute the control.

The implementation must record the exact trusted Base SHA and the digest/version of each executable dependency.

### 4.2 Untrusted PR data plane

The following are inputs only and must never be executed:
- PR head commit and Git history.
- PR file contents and filenames.
- PR-provided `.gitleaks.toml`.
- PR-provided allowlist manifests and evidence documents.
- PR workflow files and scripts.
- PR package metadata, build files, hooks, and action definitions.

The trusted validator may parse PR configuration as data under strict size, syntax, schema, and semantic limits. Parsing must not invoke a shell, plugin, dynamic loader, template evaluator, or arbitrary expression engine.

### 4.3 Credential boundary

- Use the minimum read-only repository permissions required to retrieve PR data.
- Do not expose write tokens, deployment credentials, staging secrets, production secrets, or signing keys to scanner subprocesses.
- Do not pass tokens through environment variables to untrusted tools when a narrowly scoped retrieval step can keep them isolated.
- The check publisher must use a separate, narrowly scoped capability if write access is required.
- Fork PRs must receive no secrets. The scan must remain meaningful without secrets.

## 5. Execution architecture

1. Receive the PR event and identify repository, PR number, Base ref, Base SHA, and head SHA.
2. Resolve and pin the trusted Base SHA. Reject ambiguous, missing, or moving identities.
3. Start the trusted workflow/orchestrator from the protected Base ref.
4. Retrieve the required Git objects and history for the exact PR head without checking out or executing PR-controlled content.
5. Verify that the PR head still equals the pinned head SHA before evaluation. If it changed, abort this evaluation and require a new run for the new SHA.
6. Build an isolated scan workspace containing data only. Disable Git hooks and prevent configuration-driven external filters or helpers from executing. Use explicit Git command options and sanitized environment/configuration.
7. Load the trusted scanner binary/version and verify its pinned checksum before execution.
8. Validate the PR Gitleaks configuration as untrusted data against the trusted schema and policy. The trusted policy remains authoritative.
9. Run the full-history baseline, merge-resolution inventory, line-exception checks, and necessity matrix using trusted code and explicit inputs.
10. Verify scan completeness, expected commit coverage, manifest consistency, and exact-head identity.
11. Publish a check result whose subject is the pinned PR head SHA and whose producer identity is the trusted workflow/control plane.
12. Recheck the PR head SHA before publishing. If it changed during execution, publish no success for the new head; mark this run stale/neutral or failed according to the final implementation contract and require a fresh run.

No PR-controlled code path may execute at any stage.

## 6. Policy and allowlist migration

The trusted Base validator may not yet understand the policy schema, manifests, or allowlist changes introduced by PRs #613, #616, and #617. This is a migration blocker.

Required migration sequence:
1. Define and review the trusted policy schema and accepted manifest format.
2. Add the validator and its tests to a trusted Base-controlled change, independently of the PR content it will later evaluate.
3. Validate the current committed baseline and the intended PR #613–#617 state using fixtures and immutable expected results.
4. Prove that the trusted validator rejects broad, malformed, unknown, or unpinned exceptions.
5. Only then enable the trusted workflow to evaluate the stacked PR chain.
6. Keep the existing workflow gate non-authoritative until the trusted check is active and its required-check identity is verified. Do not create a temporary bypass or mark an unverified check as required.

The PR-provided validator must never be used to validate itself.

## 7. Check identity and repository enforcement

A green scan is not an enforceable merge gate unless repository rules require the correct check from the trusted producer.

Before claiming enforcement:
- Inspect applicable branch protection and rulesets for the target branch.
- Identify the exact required check name and, where supported, its expected GitHub App/source identity.
- Confirm that a PR cannot satisfy the requirement by creating a same-named status from an untrusted workflow or alternate producer.
- Confirm behavior when the PR deletes, renames, or weakens its own workflow.
- Confirm behavior for fork PRs, synchronize events, reopened PRs, reruns, and stale-head races.

The available GitHub integration did not expose sufficient branch-protection/ruleset evidence during this design review. This remains an explicit unknown and a pre-implementation verification item. If the required-check identity cannot be bound reliably to the trusted producer, stop and evaluate Option B (independent GitHub App).

## 8. Adversarial acceptance tests

The implementation is not acceptable until the following tests pass against the exact candidate SHA:

| ID | Adversarial input or event | Required result |
|---|---|---|
| AT-01 | PR deletes its copy of the scan workflow | Trusted check still runs |
| AT-02 | PR changes workflow conditions to skip scanning | No effect on trusted check |
| AT-03 | PR changes scanner/orchestrator scripts | PR scripts are not executed |
| AT-04 | PR replaces or weakens the validator | Trusted validator remains in use |
| AT-05 | PR removes or edits the allowlist manifest | Trusted validation rejects or detects the change |
| AT-06 | PR adds a broad allowlist rule | Fail closed |
| AT-07 | PR supplies malformed or oversized config | Fail closed without executing config content |
| AT-08 | PR tampers with scanner version or checksum | Trusted pinned scanner is used; mismatch fails closed |
| AT-09 | PR changes head SHA during a run | Result is not attributed to the changed head |
| AT-10 | PR uses malicious filenames, paths, Git attributes, filters, or hooks | No arbitrary command execution |
| AT-11 | Fork PR attempts to access secrets | No secrets are available |
| AT-12 | PR deletes or renames its own job/check | Trusted required check remains independently observable |
| AT-13 | Rerun targets a different head SHA | Separate result bound to the new exact SHA |
| AT-14 | Git object/history retrieval is incomplete | No PASS; explicit incomplete/unknown result |
| AT-15 | Same-named check is emitted by an untrusted producer | It cannot satisfy the trusted required-check gate |

Tests must include positive controls proving that valid PR content can be scanned, not only negative tests proving rejection.

## 9. Implementation phases and gates

### T0 — establish enforcement facts
- Inspect branch protection/rulesets and required checks.
- Determine whether required-check identity can be tied to the trusted workflow.
- Record exact target branch and repository settings as evidence.
- If the required identity cannot be secured, stop and revisit Option B.

### T1 — trusted workflow
- Add the trusted workflow through a separately reviewed Base-controlled change.
- Pin workflow dependencies and scanner version.
- Keep permissions read-only except for a separately isolated check-publication capability.

### T2 — isolated Git acquisition
- Retrieve PR Git objects without executing PR content.
- Pin Base/head SHAs and validate before and after the scan.
- Disable hooks, filters, and untrusted Git configuration.

### T3 — trusted policy validation
- Port or implement the allowlist/necessity validator in trusted code.
- Establish compatibility with the current PR #613–#617 policy and manifest.
- Reject unknown or broader policy semantics by default.

### T4 — independent check publication
- Publish a result bound to the exact head SHA and trusted producer.
- Configure and verify the corresponding required check.
- Demonstrate that PR-controlled check names cannot spoof the required result.

### T5 — hostile verification
- Execute AT-01 through AT-15, record logs and exact SHAs, and review all failure paths.
- Verify fork, stale-SHA, rerun, incomplete-history, and check-spoofing behavior.

### T6 — integration disposition
- Re-evaluate PRs #613, #616, and #617 against the trusted check.
- Preserve their Draft/Open state until the new gate is proven and separately reviewed.
- No merge to main is authorized by this design or its documentation commit.

## 10. Failure semantics

The workflow must not return PASS when any of the following is true:
- Trusted workflow or dependency provenance is unknown.
- Base or head SHA cannot be pinned or changes during evaluation.
- Scanner checksum/version verification fails.
- Git history acquisition is incomplete.
- Validator rejects or cannot interpret the policy.
- Any expected commit, merge-resolution, line-exception, or necessity-matrix coverage is missing.
- The result cannot be bound to the trusted check identity.
- The PR head changes before result publication.

Use explicit outcomes such as PASS, FAIL, INCOMPLETE, STALE, and UNKNOWN. Do not collapse UNKNOWN or INCOMPLETE into success. A stale run must not certify a later SHA.

## 11. Threats considered and residual risks

- **Workflow self-modification:** addressed by sourcing executable workflow logic from trusted Base.
- **Indirect execution through Git:** addressed by isolated retrieval, sanitized Git configuration, and disabled hooks/filters; must be proven by tests.
- **Config parser abuse:** addressed by strict data-only parsing, resource limits, schema validation, and no dynamic evaluation.
- **Policy migration gap:** remains a blocker until the trusted Base validator understands the current policy and manifests.
- **Check spoofing or non-required check:** remains a blocker until branch protection/ruleset and producer identity are verified.
- **GitHub platform/event semantics:** must be validated against actual repository behavior; trigger selection alone is not proof of trust.
- **Compromised trusted Base or maintainer authority:** outside the protection this PR trust boundary alone can provide; protect Base changes with independent review and repository governance.

## 12. Scope and non-goals

In scope:
- Gitleaks full-history workflow trust boundary.
- Trusted policy/allowlist validation.
- Exact-SHA binding and check identity.
- Adversarial tests and merge-gate evidence.

Out of scope:
- Changing the Gitleaks findings or exception policy without separate evidence and review.
- Removing additional allowlist entries.
- Modifying unrelated CI workflows.
- Accessing or changing Staging/Production secrets.
- Deploying infrastructure.
- Merging PRs #613, #616, or #617.
- Changing the main branch or repository rules without separate authorization.

## 13. Approval and authorization record

- Design option A: approved by user in conversation on 2026-12-08.
- Commit of this design document to an independent branch: explicitly approved by user in conversation on 2026-12-08.
- Implementation: not yet authorized.
- PR creation: not authorized by this document commit.
- Merge/deployment/production mutation: not authorized.

## 14. Self-review checklist

- [x] Problem and threat boundary stated.
- [x] Selected option and rejected alternatives recorded.
- [x] PR content is explicitly treated as untrusted data.
- [x] `pull_request_target` is not treated as sufficient by itself.
- [x] Policy migration gap is explicit.
- [x] Branch protection and check identity are not falsely claimed as verified.
- [x] Credential and fork-PR boundaries are explicit.
- [x] Exact-SHA and stale-run semantics are specified.
- [x] Adversarial acceptance tests are enumerated.
- [x] Implementation phases and stop conditions are defined.
- [x] No implementation, merge, or deployment is authorized.
