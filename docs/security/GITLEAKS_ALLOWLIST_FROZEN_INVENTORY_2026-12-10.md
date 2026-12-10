# Gitleaks Allowlist Frozen Inventory

**Date:** 2026-12-10  
**Status:** Static configuration inventory; source-object and causal verification pending.  
**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`  
**Inventory commit:** `37dbcd4cbc4bef42067abfe4ef5d3066fc71e259`  
**Related design:** `docs/security/GITLEAKS_ALLOWLIST_PROOF_ARCHITECTURE_2026-12-10.md`

## 1. Inventory result

The exact `.gitleaks.toml` at the inventory commit contains 44 top-level `[[allowlists]]` entries:

| Partition | Count | Current role | Evidence status |
|---|---:|---|---|
| Residual historical / baseline entries | 15 | Commit-, path-, rule-, and pattern-scoped historical values or fixtures | Necessity not proven |
| Synthetic HMAC fixtures | 2 | Exact HMAC test-key values in two historical test files; `regexTarget = "secret"` | Necessity not proven |
| Historical line exceptions | 27 | Exact commit/path/rule/line-pattern exceptions | Necessity not proven |
| **Total** | **44** |  | **No aggregate necessity PASS** |

The 15 + 2 + 27 partition reconciles to 44. The first 17 entries are the residual set produced by the current diagnostic transformation; the remaining 27 are the entries represented in `EXPECTED_LINE_EXCEPTIONS`.

This document records what is configured, not whether any entry is necessary, benign, or optimally scoped. A description such as “synthetic”, “public”, or “non-secret” is a claim requiring evidence, not proof.

## 2. Residual 17-entry inventory

All 17 entries use `condition = "AND"`, one or more exact commit IDs, path regexes, and explicit target rules. The 15 line-target entries use `regexTarget = "line"`; the two HMAC fixtures use `regexTarget = "secret"`.

| ID | Configured purpose | Rule | Commit scope | Path scope | Target |
|---|---|---|---|---|---|
| RES-01 | curl bearer probe fixture | `curl-auth-header` | `7984973353e49b218a5621ed9257ccea0cf1fff7` | `.github/workflows/ci-live-probe.yml` | line |
| RES-02 | Worker idempotency test literals | `generic-api-key` | `af1d557bd1de6b38856e931272130774130caca4` | `cloud-engineering-connector/test/worker.test.js` | line |
| RES-03 | AWS example credential in negative test | `aws-access-token` | `2707fe59768b3a98d2598cdd3d43f9d5e57510c4` | `tests/test_audit_policy.py` | line |
| RES-04 | API-key-shaped negative-test literal | `generic-api-key` | `2707fe59768b3a98d2598cdd3d43f9d5e57510c4` | `tests/test_audit_policy.py` | line |
| RES-05 | MCP bearer fixture in worker tests | `generic-api-key` | `59e0ef03557fb9afac2cc879197e2067d074c235` | `cloud-engineering-connector/test/worker.test.js` | line |
| RES-06 | Credential-matrix test fixture | `generic-api-key` | `6c079c67e457956bd1446511fe21327da71313b1` | `cloud-engineering-connector/test/credential-matrix.test.js` | line |
| RES-07 | Worker bearer fixture | `generic-api-key` | `ffa7b132922370296651499b60bd95212c39f69b` | `cloud-engineering-connector/test/worker.test.js` | line |
| RES-08 | Architecture-analysis MCP bearer literal | `generic-api-key` | `6f01511c90782f7db45ae0b8da72cc8ed3aaab74`; `85b9f2a4e524e45fae701a7237935d868ac15bbf` | `cloud-engineering-connector/test/architecture-analysis.test.js` | line |
| RES-09 | Vault-proposal idempotency test keys | `generic-api-key` | `651dabe22b062a224f911e42ddbe043dcdec5c12` | `cloud-engineering-connector/test/write-hardening.test.js` | line |
| RES-10 | Deliberately invalid JWT test fixture | `jwt` | `4cb3f9b9a2a64ccacb704066de1974a9af134c49` | `cloud-engineering-connector/test/orchestrator-preflight.test.js` | line |
| RES-11 | HMAC worker-identity test key | `generic-api-key` | `d5ffafb6df54e26189d8494548f7693fdcfdf108` | `cloud-engineering-connector/test/orchestrator-worker-identity.test.js` | secret |
| RES-12 | HMAC outbox-publisher test key | `generic-api-key` | `a5c36d1c2e7461e38578a688133c797f541b4b46` | `cloud-engineering-connector/test/orchestrator-outbox-publisher.test.js` | secret |
| RES-13 | Queue-consumer event and idempotency identifiers | `generic-api-key` | `6dd3ef5270b89a8b76efaecf0f5c519d4dfe8eae` | `cloud-engineering-connector/test/worker.test.js` | line |
| RES-14 | Assertion-consumption idempotency fixture | `generic-api-key` | `916436f86dc076916bc5588a61b92e710a6680f9` | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger.test.js` | line |
| RES-15 | Sensitive-field rejection `apiKey` fixture | `generic-api-key` | `916436f86dc076916bc5588a61b92e710a6680f9` | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger.test.js` | line |
| RES-16 | Legacy idempotency migration fixture | `generic-api-key` | `168a5097fa6c50f4351c5d753ee0358403175a7d` | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-tenant-scope-migration.test.js` | line |
| RES-17 | Memory-sync negative fixture | `generic-api-key` | `fe0302ea9927936f70c8a4acc577cae0b140e2d7` | `cloud-agent/test/memory-sync.test.js` | line |

**Important:** RES-11 and RES-12 are the two synthetic HMAC fixtures referenced by the 15 + 2 split. They are not historical line exceptions. Their `secret` target means the exact synthetic test value is compared against the secret field; this is a distinct semantic mode and must receive its own positive and negative controls.

## 3. Historical line-exception inventory (27)

All 27 entries are configured for `generic-api-key`, `condition = "AND"`, `regexTarget = "line"`, and exact commit/path scope. The line numbers below are the source coordinates pinned in the validator's historical exception map.

| ID | Configured description | Commit | Path | Line |
|---|---|---|---|---:|
| HIST-01 | Owner command idempotency fixture | `167b676479f855a92d63b2aca575b8798128c143` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 397 |
| HIST-02 | Owner command idempotency fixture | `a5f3a65dbe8e41d09c5d23131beca4eb73342fb2` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 |
| HIST-03 | Owner command idempotency fixture | `93214555f5aa752a670c1c7c9a6d5f7b58f41cdf` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 |
| HIST-04 | Owner command idempotency fixture | `5a750037bc1bec098184b7890f66b407582b94d8` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 397 |
| HIST-05 | Owner command idempotency fixture | `5a750037bc1bec098184b7890f66b407582b94d8` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 |
| HIST-06 | Owner command idempotency fixture | `b12a3e068c8cba44039cf478f174814fc1d8f6b5` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 |
| HIST-07 | Router previous-marker test key | `ab525a63948822e195cc74f63c3a6b4340f705db` | `tools/9router-review/review.test.mjs` | 1805 |
| HIST-08 | Public ICU signing metadata | `3082b80fbaf71685827ba63de882c3d93083b96f` | `docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md` | 32 |
| HIST-09 | Public ICU signing metadata | `3082b80fbaf71685827ba63de882c3d93083b96f` | `docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md` | 70 |
| HIST-10 | Owner command idempotency fixture | `0222e99d941ded0910ae4252f66b9dfb1dd39025` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 1904 |
| HIST-11 | Owner command idempotency fixture | `75ca4409487e887279b45b66563c346015ce2342` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 1260 |
| HIST-12 | API_KEY placeholder comment | `04d76f8fd734eaf4053c86461e1204caf18d9c9c` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 1402 |
| HIST-13 | Computed scheduler idempotency identifier | `2729a325991c989cbab182967135aa76f864ac29` | `cloud-engineering-connector/worker.js` | 277 |
| HIST-14 | Public Staging OAuth KV namespace ID | `1523614ee89cf99fc31a6731b57eeed6fbf25bc2` | `cloud-engineering-connector/test/staging-release-contract.test.js` | 147 |
| HIST-15 | Public Staging OAuth KV namespace ID | `e06a5cc6de17c3538916b687939899aa3e0b7915` | `cloud-engineering-connector/staging-release-contract.js` | 192 |
| HIST-16 | Scheduler crash-loop idempotency fixture | `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | 546 |
| HIST-17 | Scheduler crash-loop idempotency fixture | `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | 567 |
| HIST-18 | Gitleaks test marker | `61b8d4cbab25414695f51fc1569b9e7f2155f003` | `security/tests/test_gitleaks_allowlist_behavior.sh` | 11 |
| HIST-19 | Gitleaks test marker | `3c54bb9e2c7e211c70dfaa1597ad7372e73186c1` | `security/tests/test_gitleaks_allowlist_behavior.sh` | 11 |
| HIST-20 | Public Git commit identifier in revalidation evidence | `3694e1ada1f02acead5eba2e3343153489c00f60` | `docs/project-state/LIVE_REVALIDATION_2026-12-07.md` | 112 |
| HIST-21 | Scheduler idempotency test inventory | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py` | 259 |
| HIST-22 | Scheduler idempotency test inventory | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py` | 260 |
| HIST-23 | Scheduler forged-intake test inventory | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py` | 261 |
| HIST-24 | Scheduler idempotency test value | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 118 |
| HIST-25 | Scheduler fetch idempotency test value | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 160 |
| HIST-26 | Scheduler forged-intake idempotency test value | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 181 |
| HIST-27 | Non-secret claim-key selector code | `95910c4e8fce4906359eda2593573464c79f88ea` | `cloud-engineering-connector/identity/tenant-directory-signer-assertion.js` | 222 |

This table mirrors the current pinned coordinate inventory. It does not yet verify that the commit objects are present, that the path resolves to the stated blob, or that the exact source line and Gitleaks coordinates match. Those checks belong to the independent oracle.

## 4. Predicate-level observations

### 4.1 Common structure

The 17 residual entries share these structural predicates:
- target rule is explicitly named;
- condition is `AND`;
- commit list is explicit;
- path is a regular expression anchored to a specific file;
- a regex list is explicit;
- target is either `line` (15 entries) or `secret` (two HMAC fixtures).

The 27 historical entries share the same top-level predicate shape and each is pinned to one commit and one path. Their regexes are intended to match an exact line pattern. These are configuration-level observations; the actual Gitleaks matching semantics still need to be verified against the pinned Gitleaks 8.30.1 implementation and controlled fixtures.

### 4.2 Risks to test

1. **Commit + path + regex conjunction:** verify that the scanner's actual AND semantics are as assumed, including multiple commit IDs in RES-08.
2. **Target distinction:** prove that `regexTarget = "secret"` behaves differently from `line` for RES-11 and RES-12; do not treat these as interchangeable.
3. **Rule targeting:** prove that each `targetRules` value selects the intended rule and no other rule.
4. **Regex breadth:** test near-miss values, whitespace, quoting, case, punctuation, and added adjacent text. Descriptions must not be used as evidence that regexes are exact.
5. **Overlapping scope:** identify same-commit/path combinations, especially RES-03 and RES-04, RES-14 and RES-15, and groups of HIST entries sharing a file and/or commit.
6. **Multiple findings per source:** test HIST-04/HIST-05 and HIST-16/HIST-17 independently; same commit/path does not imply the same line identity.
7. **Historical reachability:** verify every commit object exists in the repository's fetched object database and is included in the exact scan range.
8. **Current source drift:** verify the source blob and line digest at each historical commit; current working-tree line numbers are not a substitute.

## 5. Overlap and interaction candidates

These candidates require targeted investigation before the experiment matrix is finalized:

- RES-03 and RES-04 share commit and path but target different rules and patterns.
- RES-05 and RES-07 share a path but have different commits and patterns.
- RES-14 and RES-15 share commit and path but have different line patterns.
- HIST-01 through HIST-06 and HIST-10 through HIST-12 share the Owner command test path across multiple commits.
- HIST-16 and HIST-17 share commit and path but identify distinct lines.
- HIST-21 through HIST-23 share commit and path but identify distinct inventory lines.
- HIST-24 through HIST-26 share commit and path but identify three distinct test lines.
- HIST-08 and HIST-09 share commit and path but identify different metadata lines.

These are not proof of actual suppression interaction. They are a prioritized list for scanner-behavior and counterfactual tests.

## 6. Stage 0 exit conditions

Stage 0 is complete only when:

1. All 44 parsed configuration entries are assigned stable IDs from canonical policy content.
2. The 27 historical identities reconcile one-to-one with the 27 configured historical line exceptions.
3. The 15 + 2 residual classification is validated from actual predicate fields, not just descriptions.
4. Every commit object resolves; every path resolves to a Git blob; every line-range digest is independently computed.
5. The pinned Gitleaks 8.30.1 rule and invocation semantics are documented.
6. All overlapping predicates and candidate interactions are recorded.
7. No finding secret or raw match value is copied into the inventory or evidence artifacts.

Until all exit conditions pass, Stage 0 remains `IN_PROGRESS` and no necessity result may be promoted to `PROVEN`.
