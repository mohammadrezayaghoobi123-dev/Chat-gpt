# Gitleaks Allowlist Necessity Proof

**Status:** `PROVEN` at commit `dda70ba54799ee6c9d91163a110345c30eaf19cc` (2026-12-10).  
**Pull request:** #632 — Draft, based on PR #629's integration branch.  
**Scanner:** Gitleaks 8.30.1.

## Scope and policy result

The proof engine evaluates three distinct populations:

- 27 historical line exceptions, each pinned to immutable Git source objects and independently scanned.
- Two synthetic fixtures, kept outside the legacy necessity classification.
- The legacy baseline policy originally contained 15 entries. The isolated matrix proved that 14 suppressed no findings. Those 14 entries were removed in a separate, evidence-backed policy migration. Exactly one legacy entry remains because it is the unique suppressor of the single finding exposed by C0.

The current policy contains **30 allowlists**: 27 historical line exceptions, two synthetic fixtures, and one independently proven necessary legacy entry. The remaining legacy entry is pinned to the trusted baseline object by exact entry equality:

`Synthetic legacy idempotency identifier used only in the v7-to-v8 migration fixture; exact commit, file, literal, and rule only.`

## Evidence architecture

The manifest separates two classes of Git roots that must never be conflated:

1. **Frozen scan roots (3):** the main root, the PR #632 policy snapshot root, and the PR base root. C0, each Ci, and Cfull use this same immutable root set.
2. **Historical evidence commits (20):** explicit commit objects used for source provenance, the aggregate historical evidence scan, and independent per-commit replay. They are fetched for verification but do not widen the Cfull scan scope.

The evidence oracle is independent of the policy validator. It verifies source commit/blob identity, exact source-line digests, the manifest's full-coordinate finding identities, and the exact set of historical evidence commits. The runner fails closed on missing objects, malformed reports, duplicate identities, mismatched roots, timeout, or inconsistent scanner exit/report state.

The workflow:
- Pins Gitleaks 8.30.1.
- Copies the scanner into a fresh mode-0700 directory under `RUNNER_TEMP`; all scanner invocations use that private copy.
- Verifies both policy and generated necessity-config SHA-256 digests against the manifest.
- Keeps raw reports in private ephemeral storage and emits no Secret/Match/Line values.
- Separates the mutable in-scope baseline scan from the immutable Cfull/C0/Ci roots.
- Runs merge-resolution coverage before repository-controlled tests.

## Exact proof result

At head `dda70ba54799ee6c9d91163a110345c30eaf19cc`:

| Evidence | Result |
|---|---:|
| Frozen scan roots | 3 |
| Historical evidence commits | 20 |
| Historical findings | 27 |
| Independent commit replays | 20 |
| Single-exception counterfactual scans | 27 |
| Legacy matrix scans | 2 (C0 + one Ci) |
| C0 findings | 1 |
| Ci findings with the retained legacy entry | 0 |
| Cfull findings | 0 |
| Necessary legacy entries | 1 |
| Ineffective / redundant / interchangeable entries | 0 / 0 / 0 |
| Minimal sufficient cover count | 1 |
| Total proof scans, including Cfull | 52 |
| Merge-resolution coverage | 11 / 11 |

**Decision: `PROVEN`** (`ALL_LEGACY_ENTRIES_NECESSARY`). The historical report matched all 27 pinned identities; all 20 commit replays completed; every single-exception counterfactual reconciled; C0/Ci/Cfull agreed exactly; and the full-history baseline was clean.

Pinned digest evidence:
- Policy config: `533833d10a754e10b54beeb80044898ac0e94828c6271885d60453e012911af8`
- Generated necessity config: `700bd7c3b4fea5453cf75506999cd795cb3046e3834ce391be6a6b6c89551e3f`

Exact-head CI:
- Gitleaks Allowlist Integrity — **success**
- Full History Secret Scan — **success**

## Atomic changes made

1. Split frozen Cfull scan roots from historical evidence commit roots in the manifest and oracle.
2. Added strict validation for the exact sorted evidence-commit set and existence of every commit object.
3. Changed the aggregate historical scan to use explicit `--no-walk` evidence commits; C0/Ci/Cfull remain on frozen scan roots.
4. Isolated the pinned Gitleaks binary in a mode-0700 private directory and added independent oracle/planner/runner/identity tests to the workflow.
5. Removed the 14 legacy entries classified as ineffective; retained only the entry proven necessary by the matrix.
6. Updated policy counts, counterfactual invariants, workflow contracts, and exact SHA-256 manifest checks.

## Integration and safety boundary

- PR #632 remains Draft and unmerged.
- PR #643 is a sibling follow-up on PR #629's branch for the dispatch-claim race; it is not a dependency of this proof engine.
- PR #634, #640, and #641 remain separate integration workstreams and must be assessed against their own exact-head evidence.
- No merge to `main`, production binding, secrets change, history rewrite, or deployment is included.
- This proof validates the Gitleaks policy and its evidence pipeline only. It does not establish whole Master Brain integration readiness or close signer provisioning, trust-chain, replay-ownership, terminal receipt acknowledgement, or Scope Lock integration gaps.
