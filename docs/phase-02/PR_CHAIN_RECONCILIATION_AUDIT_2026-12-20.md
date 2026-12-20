# Registry PR-chain reconciliation audit — 2026-12-20

## Purpose and safety boundary

This document records an exact-head, read-only reconciliation of Registry PRs #706, #708, and #751. It is an evidence ledger, not authorization to rebase, merge, deploy, migrate data, rotate keys, or enable Actor Writes.

No production or Main branch was changed. No runtime data, secret, signing key, or service configuration was changed.

## Exact references observed

| PR | State | Draft | Base branch / SHA | Head branch / SHA | Mergeable |
|---|---|---:|---|---|---:|
| #706 | open | yes | `feature/registry-terminalization-evidence-quorum` / `1ef7988f0866fea30a052002975aaa01251db4dc` | `feature/registry-historical-reservation-proof-red-20261216` / `7056dd9e89dfe9ecaede3a01445f0951bd360676` | true |
| #708 | open | yes | `feature/registry-historical-reservation-proof-red-20261216` / `1a5cd53eb6c68e8861ae6a81287f9becdd8e427d` | `phase02/registry-terminalization-proof-integrity-20261216` / `3118b67d325a53ed6beffa014c361ec7c3faa884` | false |
| #751 | open | yes | `feature/registry-historical-reservation-proof-red-20261216` / `7056dd9e89dfe9ecaede3a01445f0951bd360676` | `feature/registry-persist-reservation-proof-20261219` / `f06776add64fa4078ba35181a072ada1511c4660` | true |

The GitHub compare result for #708 HEAD to #706 HEAD is `diverged`, with 28 commits ahead on the #708 side and 18 commits behind it; merge base is `1a5cd53eb6c68e8861ae6a81287f9becdd8e427d`. The compare reports changes in both `cloud-engineering-connector/tenant-registry.js` and `cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js`. This is not a docs-only branch.

## Semantic comparison

### #708

At exact HEAD `3118b67d325a53ed6beffa014c361ec7c3faa884`:

- The resolution transaction that wrote a terminal resolution event/receipt and deleted the Registry Scope Lock is removed from the inspected `resolvePermitAdmission` path.
- When legacy Directory terminal/outbox flags indicate completion, the path returns `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED` and retains the lock.
- Its added Phase 02 test exercises legacy flags (`terminal=true`, `COMPLETED`, `ACKNOWLEDGED`) and asserts that the lock remains held.
- The branch also contains Phase 02 specifications and audit documents. These are design/evidence artifacts, not proof that the described issuer, verifier, durable receipt, or transport exists.

### #706

At exact HEAD `7056dd9e89dfe9ecaede3a01445f0951bd360676`:

- Adds historical Directory reservation-proof retrieval and validates the proof's linkage to tenant, project, task, environment, operation, outbox, attempt, Registry request digest, and reservation metadata.
- The code comment explicitly distinguishes historical reservation provenance from terminal evidence.
- The inspected #706 patch still contains the prior terminal resolution transaction after reservation-proof validation. The corresponding test helper supplies a synthetic Directory receipt and synthetic reservation proof. That test demonstrates behavior under injected test inputs; it does not establish an independently issued and verifiable Directory Terminal ACK.
- Therefore, reservation-proof validation alone must not be interpreted as permission to release the Scope Lock.

### #751

At exact HEAD `f06776add64fa4078ba35181a072ada1511c4660`:

- Retains the reservation provenance checks and the fail-closed terminal ACK boundary.
- Removes the unreachable post-hold terminal release transaction and associated dead local identifiers/helper from `tenant-registry.js`.
- Its earlier changes reject persisted v2 resolution receipts that lack an independently verifiable Directory Terminal ACK; the current branch also retains fail-closed behavior for legacy terminal flags.
- This is the safest inspected Registry behavior among these three heads, but it does not implement terminalization. It deliberately prevents resolution and Scope Lock release while the independent proof chain is absent.

## Exact-head CI evidence

GitHub Actions workflow runs queried by exact HEAD SHA returned:

| PR | Workflow | Conclusion |
|---|---|---|
| #706 | Gitleaks Allowlist Integrity | success |
| #706 | Cloud Engineering Connector CI | success |
| #706 | Full History Secret Scan | success |
| #708 | Cloud Engineering Connector CI | success |
| #708 | Full History Secret Scan | success |
| #751 | Cloud Engineering Connector CI | success |
| #751 | Full History Secret Scan | success |

CI success proves only the checks actually run for those commits. It does not prove a live Directory ACK issuer, cryptographic verification against an independently governed key policy, durable cross-service replay protection, Hub-to-Backend transport, staging post-deploy behavior, or Production readiness.

## Reconciliation decision

1. Do not rebase, force-push, change the base of, or merge #708 automatically. Its source and test files overlap with #706/#751, and the branch is diverged.
2. Do not transplant #708's Registry code into #751. The #751 head already carries the stricter reservation-proof validation and terminal-ACK fail-closed behavior.
3. Preserve #708's Phase 02 documents as design inputs. Before moving any document, review its claims against the actual code and mark each statement as implemented, test-only, design-only, or unknown.
4. Treat the #706 positive terminal-release mock path as a test fixture, not as evidence of a production ACK. It must not be used to claim end-to-end terminalization.
5. Keep Scope Lock release disabled until an independent Terminal Receipt/ACK issuer, verifier, key policy, durable replay/idempotency store, and cross-service transport are implemented and tested.

## Outstanding proof obligations

- Independent Artifact Store and verifier with immutable Task/Operation/Tenant/Project bindings.
- Independently governed external-effect witness and terminal attestation.
- Ledger Terminal Receipt with signature verification and durable replay protection.
- Directory Terminal ACK with a dedicated issuer, trust policy, durable inbox/dedup, and immutable linkage to the Ledger receipt.
- Atomic local persistence and crash-safe distributed recovery across Ledger and Directory; no assumption of shared ACID.
- Registry verification of the independent ACK before any terminal resolution receipt or Scope Lock release.
- Negative tests for forged issuer, wrong audience/tenant/project/task, substituted digest, replay, key revocation, stale generation/fencing, duplicate delivery, crash at each boundary, and concurrent resolution.
- Live service transport and staging post-deploy smoke evidence.

## Non-claims

This audit does not claim that Artifact Verifier, external-effect witness, Terminal Attestation, independent Ledger Terminal Receipt, Directory Terminal ACK, or live Hub-to-Backend transport has been implemented. It does not authorize Main/Production changes, deployment, migrations, secret/key changes, or Actor Writes.
