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

| ID | Configured description | Commit | Path | Line | Git blob SHA | Line SHA-256 (incl. LF) | Static line check |
|---|---|---|---|---:|
| HIST-01 | Owner command idempotency fixture | `167b676479f855a92d63b2aca575b8798128c143` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 397 | `27fad33369ff076a7b402d1f0b0587571fb4e075` | `a7c202969da68f31652f2017f39752a7ece610d4dc57df2dc3047290733a5f3d` | MATCH |
| HIST-02 | Owner command idempotency fixture | `a5f3a65dbe8e41d09c5d23131beca4eb73342fb2` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 | `a0ade422cdbd17919653f788855de1315004bc77` | `0a12173e9eb5a77634b03cb02bf5a64ef15d2bca4eeafc2f3aa9887dad835682` | MATCH |
| HIST-03 | Owner command idempotency fixture | `93214555f5aa752a670c1c7c9a6d5f7b58f41cdf` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 | `a0ade422cdbd17919653f788855de1315004bc77` | `0a12173e9eb5a77634b03cb02bf5a64ef15d2bca4eeafc2f3aa9887dad835682` | MATCH |
| HIST-04 | Owner command idempotency fixture | `5a750037bc1bec098184b7890f66b407582b94d8` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 397 | `298cde7a8995f6abd531923d749c2cf86dd07917` | `d55f6be15a425a3379120fe2c6a0f306de08a1d80c1bfbd4f32ffc7f7a32b3bf` | MATCH |
| HIST-05 | Owner command idempotency fixture | `5a750037bc1bec098184b7890f66b407582b94d8` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 | `298cde7a8995f6abd531923d749c2cf86dd07917` | `e119e38f24f0568d938ba32207c85c72e7ff0e784ba3a9d8d8eb4011ff859287` | MATCH |
| HIST-06 | Owner command idempotency fixture | `b12a3e068c8cba44039cf478f174814fc1d8f6b5` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 516 | `d69820bbdb5162d950bdc1c63d13a71f577eca9f` | `e119e38f24f0568d938ba32207c85c72e7ff0e784ba3a9d8d8eb4011ff859287` | MATCH |
| HIST-07 | Router previous-marker test key | `ab525a63948822e195cc74f63c3a6b4340f705db` | `tools/9router-review/review.test.mjs` | 1805 | `d7d4e84aede569566da7442a0343bc1b3758bb13` | `fa119713995623454f01c125dd33078486732be20f145fe1a03cc317a3bace2e` | MATCH |
| HIST-08 | Public ICU signing metadata | `3082b80fbaf71685827ba63de882c3d93083b96f` | `docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md` | 32 | `8cb7f01d2a435383389224087683dc6f7e365c6c` | `385d4681f86d7cdcb954556889e24a93f67733cbc4ee82a962eb096546634ef4` | MATCH |
| HIST-09 | Public ICU signing metadata | `3082b80fbaf71685827ba63de882c3d93083b96f` | `docs/MASTER_BRAIN_GATE2P_R1U17_ICU79_SIGNING_IDENTITY_CANDIDATE_RECONCILIATION_2026-11-16.md` | 70 | `8cb7f01d2a435383389224087683dc6f7e365c6c` | `62d2cdd0572322b0492328c5acd07be1942aae87f8c2b7c420ad7597cf0961f1` | MATCH |
| HIST-10 | Owner command idempotency fixture | `0222e99d941ded0910ae4252f66b9dfb1dd39025` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 1904 | `bbfb394fd2f3864eb93af889d65f6f12012b01d0` | `706f7ba397ff08f1ad6cd0c5497ef6f3db11d2e0175b7dfabe667000b7362e00` | MATCH |
| HIST-11 | Owner command idempotency fixture | `75ca4409487e887279b45b66563c346015ce2342` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 1260 | `64229c8e655d6e2141941400935c7294f521198d` | `be3bdfdaecaec107b255e33c526169f6b4bc1cc07cd4657130d5c19bee219211` | MATCH |
| HIST-12 | API_KEY placeholder comment | `04d76f8fd734eaf4053c86461e1204caf18d9c9c` | `cloud-engineering-connector/cloudflare-test/orchestrator-owner-command.test.js` | 1402 | `2557dab30f2ac3a0001a91caf4b10eb5a313ad8a` | `6a1450f2e9057363867ffeb3c56b48a6a4a4d5d9bfc912d95df8d5a88e64af71` | MATCH |
| HIST-13 | Computed scheduler idempotency identifier | `2729a325991c989cbab182967135aa76f864ac29` | `cloud-engineering-connector/worker.js` | 277 | `8f30e2066883218bd9a46f86df1dacbbb3cfe528` | `837c2e88514b21d1cc667541c5f453edb510d9ab1acb35afc1c639985e265d45` | MATCH |
| HIST-14 | Public Staging OAuth KV namespace ID | `1523614ee89cf99fc31a6731b57eeed6fbf25bc2` | `cloud-engineering-connector/test/staging-release-contract.test.js` | 147 | `0e0699a72ba0288e7929d33cbd1a1f6f7f1c762e` | `8eabd2df630e963bcd3f90cc14726f9a2013c038dc404cf192d68114c3f0057e` | MATCH |
| HIST-15 | Public Staging OAuth KV namespace ID | `e06a5cc6de17c3538916b687939899aa3e0b7915` | `cloud-engineering-connector/staging-release-contract.js` | 192 | `8a8be274d9380f47196c158e6b109cbb48a0eba6` | `a2e0a02e9339bf91e12bd0a964cf06f36653492845e9b6fb99f977f42ffd2658` | MATCH |
| HIST-16 | Scheduler crash-loop idempotency fixture | `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | 546 | `a86b997320f9d9865d8f56a8de55943f7fcc4acb` | `a4a45536b070e745edacfdd60f5e5e1d469e929bfab245705d69136dd8f3a867` | MATCH |
| HIST-17 | Scheduler crash-loop idempotency fixture | `49fac6b519fcc69f4825d6a4c7cc2b8b6c3c0771` | `cloud-engineering-connector/platform-admission-scheduler/cloudflare-test/intent-queue.test.js` | 567 | `a86b997320f9d9865d8f56a8de55943f7fcc4acb` | `1672788cf0cc018e82aad53fe692864feffb06fcf6eef6162159d2d7d3da0101` | MATCH |
| HIST-18 | Gitleaks test marker | `61b8d4cbab25414695f51fc1569b9e7f2155f003` | `security/tests/test_gitleaks_allowlist_behavior.sh` | 11 | `40aa7967324607ecb7fe1a0a48e0bdcfb96b39e3` | `b44a422b70deeb684d51f1018bfac27b11aa4cbc1d8a039d201198a21bfd5124` | MATCH |
| HIST-19 | Gitleaks test marker | `3c54bb9e2c7e211c70dfaa1597ad7372e73186c1` | `security/tests/test_gitleaks_allowlist_behavior.sh` | 11 | `7464127017b91d3f131dd93e52c51a784cc17658` | `7401da5de4085b651c0b45ae4728d5f74118bcd16d9378a4d71c5b8d04e046a3` | MATCH |
| HIST-20 | Public Git commit identifier in revalidation evidence | `3694e1ada1f02acead5eba2e3343153489c00f60` | `docs/project-state/LIVE_REVALIDATION_2026-12-07.md` | 112 | `c39525bea309324a15d1b0eb060298c86b6a12f4` | `bac9830c68cfffd851adb0ead784ce9f7d9e8a482639539186e07f8cdd1c9134` | MATCH |
| HIST-21 | Scheduler idempotency test inventory | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py` | 259 | `781c6bd0dca7b0cd4d4911ea94bfa34084923c62` | `0b4fe6564191b521b47839b926c7767b0dbb6202a8e025bd6dcefee1fdcb4245` | MATCH |
| HIST-22 | Scheduler idempotency test inventory | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py` | 260 | `781c6bd0dca7b0cd4d4911ea94bfa34084923c62` | `3aa125eb08e322b8d077ebca8fb9858bda4ac6b6343148fb81ba95654cb618e0` | MATCH |
| HIST-23 | Scheduler forged-intake test inventory | `b571508615f5527871083100ec08c68d764e88fe` | `security/tests/test_gitleaks_allowlist_integrity.py` | 261 | `781c6bd0dca7b0cd4d4911ea94bfa34084923c62` | `62428a21228915f54e5a52c995fa929110024853fe3fd2f89c377707e1ca3272` | MATCH |
| HIST-24 | Scheduler idempotency test value | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 118 | `396f88989023405f636700ee134d5b887e46c022` | `507e8545b580b6e395189ae7530e711eda5788a6d720ff35d46dacc2823b66b9` | MATCH |
| HIST-25 | Scheduler fetch idempotency test value | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 160 | `396f88989023405f636700ee134d5b887e46c022` | `c6b820a692fa4b9b48cdbdd740725a2b5fdf62d6455db8bc0a7cc69302c883aa` | MATCH |
| HIST-26 | Scheduler forged-intake idempotency test value | `da274eb8ed472c543465205384df0572f37f6c0f` | `cloud-engineering-connector/test/platform-admission-scheduler.test.js` | 181 | `396f88989023405f636700ee134d5b887e46c022` | `7fc9a006234ed6764bb189d4c9568a4d920f22a62bb24fe36b48472587ea9680` | MATCH |
| HIST-27 | Non-secret claim-key selector code | `95910c4e8fce4906359eda2593573464c79f88ea` | `cloud-engineering-connector/identity/tenant-directory-signer-assertion.js` | 222 | `b92ddc0dd16930e849d5e97310980509040a092b` | `e56b0f454e4c18f66778a53f7ca0cc9e82dfecce470112f91b7010ffa220b935` | MATCH |

All 27 rows were fetched at their exact commit and path. The returned Git blob SHA is recorded above, and the configured line regex matched the stated source line in every case (27/27). Each line digest is SHA-256 over the decoded Git blob's exact UTF-8 source-line bytes, including its LF terminator; all 27 source lines use LF. The digest convention is intentionally line-local and does not include adjacent lines. This establishes source identity and static config consistency only; it does not prove scanner necessity or benign classification.

## 4. Predicate-level observations

### 4.1 Common structure

The 17 residual entries share these structural predicates:
- target rule is explicitly named;
- condition is `AND`;
- commit list is explicit;
- path is a regular expression anchored to a specific file;
- a regex list is explicit;
- target is either `line` (15 entries) or `secret` (two HMAC fixtures).

The 27 historical entries share the same top-level predicate shape and each is pinned to one commit and one path. Their regexes are intended to match an exact line pattern. These are configuration-level observations. The repository workflow pins Gitleaks `8.30.1` through `GITLEAKS_VERSION`, and the full-history script expects a `gitleaks-8.30.1` binary. The exact coordinate semantics and actual scanner matching semantics still need verification against that pinned implementation and controlled fixtures.

### 4.2 Risks to test

1. **Commit + path + regex conjunction:** verify that the scanner's actual AND semantics are as assumed, including multiple commit IDs in RES-08.
2. **Target distinction:** prove that `regexTarget = "secret"` behaves differently from `line` for RES-11 and RES-12; do not treat these as interchangeable.
3. **Rule targeting:** prove that each `targetRules` value selects the intended rule and no other rule.
4. **Regex breadth:** test near-miss values, whitespace, quoting, case, punctuation, and added adjacent text. Descriptions must not be used as evidence that regexes are exact.
5. **Overlapping scope:** identify same-commit/path combinations, especially RES-03 and RES-04, RES-14 and RES-15, and groups of HIST entries sharing a file and/or commit.
6. **Multiple findings per source:** test HIST-04/HIST-05 and HIST-16/HIST-17 independently; same commit/path does not imply the same line identity.
7. **Historical reachability:** verify every commit object exists in the repository's fetched object database and is included in the exact scan range.
8. **Current source drift:** verify the source blob and line digest at each historical commit; current working-tree line numbers are not a substitute.


### 4.3 Pinned Gitleaks 8.30.1 runtime semantics

The upstream source at tag `v8.30.1` was inspected directly. The relevant behavior is:

- `condition = "AND"` requires all configured non-empty predicates to pass: commit, path, regex, and/or stop-word checks. This is not a commit/path-only conjunction.
- The regex list is evaluated with `anyRegexMatch`; multiple regex patterns are alternatives within that predicate. They are not an implicit AND across all patterns.
- `regexTarget = "secret"` is explicitly accepted and normalized to the empty/default target. The default target is the detected secret value. It is not a configuration error.
- `regexTarget = "line"` evaluates the entire current source line. `regexTarget = "match"` evaluates the rule match.
- The finding's `StartColumn` and `EndColumn` are calculated from the match byte offsets, not necessarily from the extracted secret when a rule uses a capture group. The implementation uses a one-based start column and an end offset corresponding to the inclusive final byte column for a single-line match. Line numbers are offset by the fragment's starting line.
- The pinned repository workflow sets `GITLEAKS_VERSION = "8.30.1"`; the full-history script uses the corresponding `gitleaks-8.30.1` binary path.

This source inspection resolves the `secret` alias hypothesis and establishes the semantics that the oracle and fixture matrix must model. It does not replace execution tests against the pinned binary. The existing synthetic HMAC test validates exact fixture extraction and a one-character negative mutation, but a separate scanner integration test is still required to prove the actual Gitleaks allowlist behavior.

**Coordinate caution:** the current 27-entry historical map pins commit/path/line only. It does not contain real Gitleaks `StartColumn`/`EndColumn` values. Existing tests that construct sample full-coordinate records are contract tests, not evidence that those coordinates were observed from the historical scanner. The independent oracle must obtain and verify actual coordinates from redacted Gitleaks output before any full-coordinate claim is accepted.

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
