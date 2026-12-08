# Gitleaks Controller B2 — Atomic Design Specification

**Date:** 2026-12-08  
**Status:** DESIGN CANDIDATE — NOT IMPLEMENTED  
**Source:** mohammadrezayaghoobi123-dev/Chat-gpt  
**Related design:** 2026-12-08-gitleaks-trusted-workflow-design.md

## 1. Purpose

B2 moves trusted orchestration and Check publication into a separate Controller repository. A scheduled poller discovers source PRs, disposable GitHub-hosted runners scan exact Git objects, and a separately installed GitHub App publishes the terminal Check.

This document is design-only. It does not create a repository, App, key, secret, workflow, ruleset, required Check, PR, merge or deployment. Implementation remains unauthorized.

## 2. Live baseline — refresh before implementation

The 2026-12-08 read-only audit found:

- The source repository is public; main is its default branch.
- The active main Ruleset does not require status checks.
- The Branch Protection required-status-check endpoint returned 404: required status checks are not enabled.
- Branch Protection requires one approval and conversation resolution; force pushes and deletion are disabled.
- Actions allows all Actions, SHA pinning is not required, and default GITHUB_TOKEN permissions are read-only.
- Current Gitleaks workflows execute scripts from a PR-controlled checkout and publish checks under the generic GitHub Actions App identity.
- PRs #613, #616 and #617 were open, Draft, same-repository stacked PRs at the captured SHAs.

These are time-bound observations. Re-read all settings, PR SHAs, workflow files and check runs before implementation.

## 3. Topology

Source repository: untrusted PR metadata and Git objects
    |
    | read-only acquisition
    v
Separate public Controller repository: protected default branch
    |
    +-- Poller / Dispatcher / Publisher
    |      App private key; short-lived installation token
    |      GitHub metadata APIs only; no PR object parsing
    |
    +-- workflow_dispatch on Controller main
           |
           +-- Scanner A: pinned Gitleaks, fresh VM, no secrets, no OIDC
           +-- Scanner B: independent engine, fresh VM, no secrets, no OIDC
           +-- Inventory verifier: separate VM, no secrets, no OIDC

The Controller re-reads live PR state and updates an App-owned Check only after identity, scanner, inventory, freshness and integrity checks pass.

## 4. Security invariants

| ID | Invariant | Failure handling |
|---|---|---|
| B2-INV-001 | Controller code and policy come only from its protected default branch. | Reject |
| B2-INV-002 | App private key and installation token exist only in poller/publisher trust zone. | Stop; credential incident |
| B2-INV-003 | Scanner and inventory jobs receive no App key, publisher token or OIDC permission. | Reject |
| B2-INV-004 | PR scripts, Actions, hooks, filters, submodules, LFS filters and artifacts are never executed. | Fail closed |
| B2-INV-005 | Scanner policy and validators are Controller-owned, not PR-owned. | Reject |
| B2-INV-006 | Every result binds repository ID, PR number, head/base SHA, policy digest and toolchain digest. | STALE/UNKNOWN |
| B2-INV-007 | Two independent scanner lanes and independent object inventory must agree. | No PASS |
| B2-INV-008 | Final Check is published by the dedicated GitHub App. | No PASS |
| B2-INV-009 | Publisher re-reads current PR state immediately before publication. | STALE |
| B2-INV-010 | Partial, contradictory or malformed evidence never becomes PASS. | INCOMPLETE/UNKNOWN |
| B2-INV-011 | No source ruleset, workflow, branch or PR mutation in this design stage. | Stop |
| B2-INV-012 | Implementation, App creation, secrets, merge and deployment require separate authorization. | Stop |

## 5. Controller governance and credential boundary

A public Controller repository is a candidate because standard GitHub-hosted runners are free for public repositories. Public visibility does not make the repository trusted.

Before storing the App key as a Controller Actions secret:

- Protect the default branch against force-push and deletion.
- Restrict write/admin access to trusted credential custodians.
- Inventory every actor with write access. GitHub documents that users with repository write access can read repository Actions secrets.
- If every writer cannot be trusted, do not store the App key in Actions secrets; keep B2 blocked or use an independently governed credential store.
- Do not define secret-bearing pull_request or pull_request_target workflows.
- Do not run untrusted workflow_run artifacts, scripts or PR checkouts in privileged jobs.
- Pin Actions to full commit SHAs; prefer native scripts in privileged jobs.
- Protect privileged workflow files and monitor Controller membership changes.

Branch protection and CODEOWNERS reduce accidental changes but do not stop a malicious trusted writer from attempting to exfiltrate repository secrets.

## 6. Credentials and permissions

| Credential | Scope | Allowed use |
|---|---|---|
| Source GitHub App key | Controller poller/publisher only | Mint short-lived source installation token |
| Source App installation token | Source repository | Checks write and statuses write candidates only |
| Controller GITHUB_TOKEN in poller | Controller repository only | Actions write for dispatch/reconciliation; contents read if required |
| Controller GITHUB_TOKEN in scanner | Controller repository only | Contents read for trusted scripts/tool manifest only |
| Scanner A/B and inventory jobs | None | No secrets, no OIDC, no publisher credential |

The Checks API requires a GitHub App with checks:write to create Check Runs. Ruleset expected-source guidance requires the selected App to have statuses:write and a recent check associated with the required rule. These are separate permissions and must be validated independently.

The workflow_dispatch REST endpoint requires Actions:write. GitHub documents workflow_dispatch and repository_dispatch as exceptions to the normal GITHUB_TOKEN anti-recursion rule. The Controller poller can therefore dispatch using its Controller-scoped GITHUB_TOKEN, without a PAT or source-repository App Actions permission. The workflow file must exist on Controller main and the returned run ID must be recorded. Verify this in a disposable Controller repository.

## 7. Poller and scheduling contract

- Scheduled workflows run on the latest default-branch commit; the shortest supported interval is five minutes.
- Schedules can be delayed or dropped, and public-repository schedules can be disabled after 60 days without repository activity. Five minutes is not an SLA.
- Poll all open PRs with pagination; do not rely only on a cursor.
- Read immutable source repository ID, PR number, head repository ID, head SHA, base ref, base SHA, state and draft status.
- Treat title, body, labels, branch names, author text and PR URLs as tainted. Never interpolate them into commands, paths, API hosts or workflow expressions.
- Build API endpoints from fixed host/repository constants and validated numeric PR number. Never follow PR-supplied clone/API URLs.
- Dispatch inputs as structured API fields; validate on both sides.
- Evaluation key: schema version, repository ID, PR number, head SHA, base SHA, policy digest and toolchain digest.
- Reconcile active evaluations before starting new ones. Duplicate polls are idempotent.
- Re-read PR metadata immediately before publication. Head/base/policy/toolchain change invalidates old results.
- Delayed, dropped or stale polling makes freshness UNKNOWN; old PASS is not current.
- Use one poller concurrency group without cancel-in-progress and a separate evaluation lock per PR and identity tuple.

## 8. Untrusted Git acquisition and scanning

- Use a fresh bare repository on each disposable runner.
- Fetch explicit refs and exact head/base object identities; verify fetched objects equal requested SHAs.
- Independently enumerate reachable commits and object types.
- Never checkout the PR working tree or run PR code.
- Disable system/global Git configuration, prompts, hooks, replacement objects, grafts, file/ext protocols, recursive submodules and LFS smudge/filter execution.
- Do not inherit credential helpers.
- Bound object count, pack size, memory, disk and wall time based on measurement.
- Malformed objects, missing parents, pack errors, hash mismatch or incomplete enumeration return INCOMPLETE/UNKNOWN.

Lane A is pinned Gitleaks with Controller-owned policy and tool digest. Lane B is a materially different scanner implementation, selected after testing accuracy, history coverage and performance. Lane C is an independent inventory verifier on a separate fresh VM; it does not trust scanner-reported counts.

PASS requires all of:
- Lane A PASS.
- Lane B PASS.
- Lane C complete.
- Exact identity match.
- Current PR head/base and fresh state.

Every evaluation records schema version, one-use evaluation ID, source repository ID, PR number, head/base SHA, Controller repository/commit/workflow SHA, workflow run ID/attempt, policy/toolchain digest, inventory digest, both scanner-result digests, coverage status, finding count, timestamps and terminal state.

Artifacts are data-only and never executed. The publisher computes downloaded artifact digests. Artifact Attestation can establish provenance and integrity, but not semantic correctness; attestation alone never authorizes PASS.

Two independent scanner lanes reduce single-scanner compromise risk but do not prove mathematical correctness. GitHub-hosted VM isolation, Controller integrity, GitHub job-result reporting and scanner independence remain trust assumptions. Common-mode compromise remains possible.

## 9. State machine and publication

States: DISCOVERED -> CHECK_PENDING -> DISPATCHED -> SCANNING -> VERIFYING -> PASS/FAIL/INCOMPLETE/UNKNOWN/STALE/CANCELLED.

- Head SHA change invalidates the old evaluation.
- Base SHA change invalidates it when strict-base or merge-resolution scope changes.
- Policy/toolchain digest change invalidates old results even if PR SHA is unchanged.
- A new run attempt cannot reuse an earlier attempt's artifact as current.
- Late results from old identities are rejected.
- neutral, skipped and success must not represent incomplete/unknown evidence.
- The App creates/updates a uniquely named Check on the exact intended SHA and records its Check Run ID.
- Before terminal update, re-fetch PR state, repository ID, PR number, head/base SHA, policy and toolchain digests.
- Expected-source selection in Rulesets is a separate governance operation; no source Ruleset mutation is authorized here.

## 10. Fork PR and secret-custody blockers

The current Gitleaks chain is same-repository. Do not assume the App can create a Check on a fork PR's head SHA from an installation on the base repository. GitHub documents that Checks API runs look for pushes in the repository where they were created; fork pushes may not be detected there and the associated pull_requests collection may be empty.

A disposable-repository test must establish that an App installed only on the base repository can create a Check on the exact fork head SHA, that the Check is associated with the intended PR, that the expected-source rule accepts it, that a same-name Check from another producer is rejected, and that fork head updates invalidate prior PASS. Do not install the App into arbitrary contributor forks as a workaround. Until proven, fork PRs are UNSUPPORTED/UNKNOWN and must not receive PASS.

Controller repository write access is a P0 credential boundary: every Controller writer can access Actions secrets. If all writers cannot be trusted, the App key must remain outside Actions secrets and B2 remains blocked.

## 11. P0 and P1 acceptance

P0 before implementation:
- Controller governance and writer membership verified; no untrusted writers can access App credentials.
- No secret-bearing workflow runs from a Controller PR or untrusted event.
- Poller GITHUB_TOKEN limited to Controller actions:write and necessary contents:read; scanner jobs have no actions:write or id-token:write.
- workflow_dispatch from Controller main starts exactly one scanner workflow and returns a recorded run ID.
- PR metadata injection tests pass.
- App key confined to poller/publisher trust zone.
- Scanner A/B and inventory jobs use separate fresh VMs with no secrets and no OIDC.
- Exact source repository/PR/head/base, policy and toolchain binding proven.
- No PR-controlled code or artifact is executed.
- Two materially different scanner engines and independent coverage verification are benchmarked.
- Forged PASS from one compromised lane is blocked by the other lane and inventory verifier.
- Stale, replayed, duplicate, cross-PR and cross-SHA reports are rejected.
- Publisher independently reconciles expected workflow/job metadata and attempts.
- App Check and expected-source enforcement pass in a disposable repository.
- Fork-head Check association is proven, or fork support is explicitly unsupported.
- UNKNOWN/INCOMPLETE cannot become PASS.

P1 before production enforcement:
- Poller freshness detects delayed/dropped schedule and 60-day schedule disablement.
- Pagination, API rate limits, overlapping pollers and interrupted-run recovery are tested.
- Runner timeout, disk exhaustion, malformed Git packs and scanner crashes fail closed.
- Logs/artifacts contain no credentials.
- App key rotation/revocation and incident response are tested.
- Rollback is proven and full PR chain is re-evaluated at refreshed SHAs.

## 12. Hostile test matrix

| ID | Attack/fault | Expected outcome |
|---|---|---|
| B2-AT-001 | Source PR edits its workflow | Controller remains unaffected |
| B2-AT-002 | Controller PR tries to access key | No privileged PR workflow runs |
| B2-AT-003 | Controller pull_request_target trigger | Not configured |
| B2-AT-004 | Scanner reads App key | No key in process/env/filesystem |
| B2-AT-005 | Scanner requests OIDC | Denied |
| B2-AT-006 | PR replaces Gitleaks policy | Candidate policy not authoritative |
| B2-AT-007 | PR adds Git hook/filter | Not executed |
| B2-AT-008 | PR adds submodule/LFS/ext/file URL | No unsafe fetch/recursive execution |
| B2-AT-009 | Malformed pack/object | INCOMPLETE/UNKNOWN |
| B2-AT-010 | Scanner A exploits and forges PASS | Scanner B/inventory blocks PASS |
| B2-AT-011 | Scanner B exploits and forges PASS | Scanner A/inventory blocks PASS |
| B2-AT-012 | Scanner lanes disagree on counts | INCOMPLETE/UNKNOWN |
| B2-AT-013 | Reachable commit omitted | INCOMPLETE/UNKNOWN |
| B2-AT-014 | Head SHA substituted | Reject cross-SHA |
| B2-AT-015 | Base SHA/merge base substituted | Reject or re-evaluate |
| B2-AT-016 | Old PASS replayed on new head | STALE |
| B2-AT-017 | Report replayed from another PR | Reject cross-PR |
| B2-AT-018 | Same repo name, different repo ID | Reject |
| B2-AT-019 | Duplicate poller dispatch | Idempotent; no duplicate PASS |
| B2-AT-020 | Scanner cancelled during enumeration | INCOMPLETE/CANCELLED |
| B2-AT-021 | PR changes during scan | Old result cannot PASS current head |
| B2-AT-022 | Base moves before publication | Strict-base revalidation |
| B2-AT-023 | Wrong workflow event/ref/SHA | Reject run |
| B2-AT-024 | Required job skipped/missing | No PASS |
| B2-AT-025 | Valid attestation over forged report | Attestation alone cannot PASS |
| B2-AT-026 | Same-name Check from Actions App | Cannot satisfy expected App |
| B2-AT-027 | App token lacks checks:write | Publication fails closed |
| B2-AT-028 | Ruleset cannot select App | Reject App gate design |
| B2-AT-029 | Poller delayed/dropped | Freshness UNKNOWN |
| B2-AT-030 | Schedule auto-disabled | Liveness monitor detects |
| B2-AT-031 | Rate limit/pagination incomplete | UNKNOWN/INCOMPLETE |
| B2-AT-032 | Malformed/oversized report | Reject |
| B2-AT-033 | Exact identity, both scans, full inventory pass | App-owned PASS on exact SHA |
| B2-AT-034 | Scanner diagnostics contain secrets | Redact/withhold |
| B2-AT-035 | App key rotates mid-run | Re-authenticate; reject stale token |
| B2-AT-036 | PR metadata has shell/path injection | No injection |
| B2-AT-037 | PR supplies malicious API/clone URL | Fixed host only |
| B2-AT-038 | Dispatch input contains injection | Reject |
| B2-AT-039 | Scanner workflow references App key | Static test fails |
| B2-AT-040 | Scanner requests write/OIDC permissions | Policy test rejects |
| B2-AT-041 | Untrusted Controller writer exists | No App key in Actions secrets |
| B2-AT-042 | Fork head SHA absent from base repo | No assumed Check association |
| B2-AT-043 | Fork Check not associated with PR | No PASS |
| B2-AT-044 | Fork PR changes during scan | Old result STALE |
| B2-AT-045 | Controller write membership changes | Stop and revalidate secret boundary |
| B2-AT-046 | Poller dispatches via GITHUB_TOKEN | Exactly one run ID recorded; scanner remains read-only |

## 13. Atomic phases — not authorized

| Phase | Scope | Exit evidence |
|---|---|---|
| B2-0 | Refresh source governance and Controller feasibility | Live settings and permissions |
| B2-1 | Create Controller repo and governance baseline | Read-only access/branch policy review |
| B2-2 | Metadata-only poller | Pagination/idempotency/stale-head tests |
| B2-3 | Isolated Git acquisition | Adversarial object/protocol tests |
| B2-4 | Gitleaks lane | Exact-head/full-history tests |
| B2-5 | Independent scanner | Differential accuracy/performance corpus |
| B2-6 | Inventory verifier | Exact object reconciliation |
| B2-7 | Publisher and Check lifecycle | Forgery/replay/SHA/App identity tests |
| B2-8 | Expected-source disposable test | Same-name/different-App negative test |
| B2-9 | Re-evaluate PR #613/#616/#617 | Fresh exact-SHA and hostile-review evidence |
| B2-10 | Separate enforcement decision | Explicit authorization before source Ruleset change |

Each phase is an independent change with a diff, evidence, rollback and hostile review. A failed/unknown phase cannot be bypassed.

## 14. Rollback and residual risk

- Revoke App installation/credentials if exposure is suspected.
- Stop pending evaluations and preserve sanitized evidence.
- Re-run only after key, Controller workflow, toolchain and source identity are revalidated.
- Restore the last reviewed Controller commit; never disable a required check as a recovery shortcut.
- No emergency bypass converts UNKNOWN/INCOMPLETE into PASS.
- GitHub-hosted runner isolation and GitHub job-result reporting remain trusted.
- Two scanners can still share common-mode vulnerabilities.
- A compromised Controller maintainer or App key can compromise future evaluations.
- Polling is best-effort, not real-time.
- Full-history scans may exceed runner budgets; measure actual runtime/disk.
- Artifact Attestation proves provenance, not semantic correctness.

## 15. Official references

- Rulesets and expected status-check source: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets
- Actions secret access and least privilege: https://docs.github.com/en/actions/reference/security/secure-use
- Checks API and fork association behavior: https://docs.github.com/en/rest/checks/runs
- Workflow dispatch API: https://docs.github.com/en/rest/actions/workflows
- GITHUB_TOKEN workflow-trigger exceptions: https://docs.github.com/en/actions/concepts/security/github_token
- Compromised runners: https://docs.github.com/en/actions/concepts/security/compromised-runners
- Schedule semantics: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
- Public GitHub-hosted runners: https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- Artifact Attestation and its limitations: https://docs.github.com/en/actions/concepts/security/artifact-attestations
- Workflow runs/jobs API: https://docs.github.com/en/rest/actions/workflow-runs


## 16. Traceability matrix

Each invariant must have at least one directly relevant hostile test or a separately recorded governance proof. A passing test is valid only for the exact controller workflow, toolchain, policy and source identity recorded in its evidence record.

| Invariant | P0/P1 | Primary hostile tests | Additional required evidence |
|---|---|---|---|
| B2-INV-001 — trusted Controller source | P0 | AT-001, AT-002, AT-003, AT-023 | Workflow path, default-branch ref and exact workflow SHA |
| B2-INV-002 — App key confined to poller/publisher | P0 | AT-004, AT-039, AT-041, AT-045 | Secret access inventory and Controller writer membership |
| B2-INV-003 — scanners have no credentials/OIDC | P0 | AT-004, AT-005, AT-040 | Effective job permissions and runner environment inspection |
| B2-INV-004 — PR data never executed | P0 | AT-006, AT-007, AT-008, AT-009, AT-037, AT-038 | Process execution trace and Git environment proof |
| B2-INV-005 — trusted policy provenance | P0 | AT-006, AT-015, AT-039 | Policy digest and trusted Controller revision |
| B2-INV-006 — immutable identity binding | P0 | AT-014, AT-015, AT-016, AT-017, AT-018, AT-021, AT-022, AT-044 | Exact repository ID, PR, head/base SHA and policy/toolchain digest |
| B2-INV-007 — dual scanner plus inventory agreement | P0 | AT-010, AT-011, AT-012, AT-013, AT-024, AT-031 | Independent scanner digests and separately computed inventory digest |
| B2-INV-008 — independent App Check publisher | P0 | AT-026, AT-027, AT-028, AT-042, AT-043 | Check Run ID, App ID, exact SHA, expected-source association |
| B2-INV-009 — live PR revalidation before publication | P0 | AT-021, AT-022, AT-044 | Before/after PR metadata snapshots and publisher decision |
| B2-INV-010 — fail-closed result semantics | P0 | AT-009, AT-012, AT-013, AT-020, AT-024, AT-029, AT-031, AT-032 | State transition and Check conclusion for every failure class |
| B2-INV-011 — source repository remains unchanged | Governance | No source-write test is authorized in this phase | Before/after main SHA, source Ruleset/Branch Protection snapshots, and documented absence of mutating calls |
| B2-INV-012 — no implementation without separate approval | Governance | Not a scanner test | Separate explicit approval record for each implementation/credential/settings/merge/deployment phase |

### Coverage rules

- Every B2-INV entry must have at least one primary test or governance proof.
- Every B2-AT test must map back to at least one invariant; otherwise it is either redundant or an untracked requirement and must be justified.
- A test that was not executed is NOT_RUN, not PASS.
- Missing platform capability, unsupported fork association, missing permissions, or unavailable logs is UNKNOWN/BLOCKED, never PASS.
- A test result applies only to the exact controller commit, workflow SHA, policy digest, toolchain digest, runner image and source SHA recorded in its evidence.
- A change to any of these inputs invalidates the dependent evidence and requires targeted reruns.

## 17. Atomic evidence record and test exit criteria

Every test execution must produce a separate evidence record with at least:

| Field | Requirement |
|---|---|
| evidence_id | Unique immutable identifier |
| test_id | One B2-AT identifier or governance check |
| controller_commit_sha | Exact trusted controller commit |
| workflow_sha | Exact workflow definition SHA |
| source_repository_id | Immutable repository ID |
| pr_number | Numeric PR number where relevant |
| head_sha / base_sha | Exact tested commit identities |
| policy_digest / toolchain_digest | Digests of trusted policy and tools |
| runner_image | Exact runner image/version |
| run_id / run_attempt | Exact workflow run and attempt |
| expected_result | Explicit attack-resistant expected outcome |
| observed_result | Actual result, not a summary inferred from a green badge |
| state | PASS, FAIL, UNKNOWN, BLOCKED, or NOT_RUN |
| artifact_digest | SHA-256 of sanitized evidence artifact |
| timestamp_utc | UTC timestamp of observation |
| reviewer_note | Explanation of deviations and residual uncertainty |

### State definitions

- PASS: the full test procedure executed and every asserted result matched the expected result.
- FAIL: the procedure executed and at least one asserted security property was violated.
- UNKNOWN: evidence is insufficient, contradictory, malformed or unavailable.
- BLOCKED: a prerequisite capability or authorization is absent; the test was not validly executed.
- NOT_RUN: no execution was attempted.

A job's conclusion alone is not the evidence record. The record must include exact identities, expected/observed values, artifact digest and the test's own exit criteria. All logs and artifacts must be scrubbed of secrets before evidence storage.

### Atomic test protocol

1. Freeze the exact Controller commit, workflow SHA, policy digest and toolchain digest.
2. Create a disposable test fixture containing only the single scenario under test.
3. Execute one hostile test; do not combine several independent fault conditions in a way that obscures causality.
4. Capture expected/observed result, run ID/attempt, logs, digests and environment metadata.
5. Re-run a positive control after a negative test to prove the harness still works.
6. Have the hostile reviewer inspect the result and all side effects.
7. Mark the test PASS/FAIL/UNKNOWN/BLOCKED/NOT_RUN with the exact evidence reference.
8. Destroy or quarantine the disposable fixture and verify cleanup.
9. Do not promote test artifacts or credentials into the source repository.
10. Any failed or unknown P0 test blocks implementation.

### Change-impact protocol

| Changed element | Minimum invalidated evidence |
|---|---|
| Controller workflow | All workflow-provenance, permissions, OIDC, dispatch, run-binding and publication tests |
| Scanner binary/version | Both scanner accuracy, coverage, differential and resource-budget tests |
| Trusted policy/allowlist | All policy provenance, exception, history scan and exact-result tests |
| Git acquisition logic | All Git-object, ref, protocol, coverage and malformed-object tests |
| GitHub App permissions or installation | App Check, expected-source, fork association and token-scope tests |
| Controller writer membership | Secret-custody and privileged-workflow trust tests |
| Source PR head/base SHA | All evaluation results for the prior identity |
| Runner image or Git version | Acquisition, scanner, resource and isolation tests |

## 18. Final status

B2 is the leading design candidate, not an approved implementation. P0 remains BLOCKED until every mandatory gate is backed by evidence.

No Controller repository, GitHub App, key, secret, workflow or required check has been created. No source workflow, Ruleset, Branch Protection, PR, merge or deployment has been changed. The next permitted engineering work is read-only capability validation and, only after separate authorization, isolated disposable-repository tests.
