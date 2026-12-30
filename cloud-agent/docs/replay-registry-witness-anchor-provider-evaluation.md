# Replay Registry Witness / Anchor Provider Evaluation

**Phase:** D — provider and trust-boundary preflight.
**Status:** REVIEW REQUIRED — no provider resource has been created and no public attestation has been written.

## 1. Decision summary

**Recommended prototype topology:** Cloudflare SQLite-backed Durable Object as the transactional Witness, plus a dedicated protected GitHub Actions signer workflow in a purpose-built public repository, using GitHub Artifact Attestations and the Sigstore Public Good Instance as the independent Anchor.

This is a candidate architecture, not a production GO. A public signer repository is required for the public Sigstore transparency-log behavior on GitHub Free/Pro/Team. The existing `mohammadrezayaghoobi123-dev/master-brain-security-engine` repository was checked through GitHub metadata and is **PRIVATE**. It therefore cannot be treated as the public signer repository for this design on the current plan. No assumption is made that this repository can be made public.

The existing public `mohammadrezayaghoobi123-dev/Chat-gpt` repository is technically eligible for public Artifact Attestations, but using the Registry codebase itself as the independent signer would weaken control-plane separation. It is not selected by default.

**Decision still required:** authorize creation/use of a separate public signer repository, or explicitly accept the weaker trust separation of using the existing public Chat-gpt repository. No repository is created by this PR.

## 2. Candidate topology

```text
Replay Registry Worker
  - validates caller
  - persists PREPARED intent
  - remains RECOVERY_REQUIRED until external proof verifies
                 |
                 v
Cloudflare Witness Durable Object (SQLite)
  - operation-ID idempotency
  - identity uniqueness
  - per-shard CAS sequence and hash chain
  - complete local append log
  - read-only authoritative event retrieval
                 |
                 v
Dedicated protected public GitHub Actions signer
  - fetches authoritative event from Witness by operation ID
  - validates event hash, sequence, predecessor, shard map and policy
  - creates a custom in-toto/Sigstore attestation using OIDC
                 |
                 v
Sigstore Public Good Instance / Rekor
  - immutable public transparency entry
  - signed entry timestamp and inclusion proof
  - publicly retrievable attestation material
                 |
                 v
Witness finalizes only after attestation and inclusion evidence verify
                 |
                 v
Registry verifies the same evidence, applies local projection, then may respond
```

The signer must fetch authoritative bytes from Witness. It must not sign event JSON supplied by a caller, dispatch input, or untrusted artifact. Signer identity must be pinned by repository, workflow path, protected ref, and exact approved workflow commit. Any identity/pin change is a trust-root change.

## 3. Verified repository and plan constraints

- `master-brain-security-engine`: GitHub metadata reports `visibility=private`. It is not eligible to use GitHub's public-good Sigstore path on Free/Pro/Team.
- `Chat-gpt`: GitHub metadata reports `visibility=public`. It is technically eligible, but shares the Registry repository trust domain and is not the preferred independent signer.
- Preferred isolation: a dedicated public signer repository, subject to explicit user approval before repository creation.
- GitHub documents that public-repository attestations use the Sigstore Public Good Instance and are written to an immutable, publicly readable transparency log. Private/internal repositories use GitHub's private Sigstore instance, which does not provide that public transparency log.
- Cloudflare Durable Objects remain a candidate Witness only. The account-wide quota and shared-administrator risk must be measured and explicitly accepted before creating resources.

Official sources:
- https://docs.github.com/en/actions/concepts/security/artifact-attestations
- https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations
- https://github.com/actions/attest
- https://developers.cloudflare.com/durable-objects/platform/pricing/

## 4. Event representation and verification contract

One attestation is intended per accepted Witness event.

- **Subject:** SHA-256 digest of the canonical Replay Event v1 envelope.
- **Predicate type:** versioned URI for the Master Brain Replay Registry event schema.
- **Predicate body:** complete canonical event envelope required for archive reconstruction.
- **Synthetic test restriction:** the first public entry must be explicitly marked synthetic and non-production; use only fabricated namespace, operation ID, identity tuple, signer ID, key ID and deterministic fixture digest. Never include actual user, tenant, workflow, repository secret, token, or Production metadata.
- **Signer identity:** exact public repository, workflow path, protected ref and approved commit SHA.
- **Transparency evidence:** Sigstore bundle, Rekor entry identity/index, signed entry timestamp, inclusion proof, root hash and signed checkpoint.

Before finalization, the verifier must establish:
1. Sigstore bundle signature and certificate chain against the trusted Sigstore root.
2. Certificate identity matches the exact pinned signer workflow and approved ref/commit policy.
3. Subject digest equals the canonical event hash.
4. Predicate payload matches the authoritative Witness event.
5. Rekor inclusion proof and signed checkpoint verify.
6. Sequence, predecessor hash, epoch, shard-map version and identity-derived shard assignment are valid.
7. Operation-ID idempotency and original logical request hash remain unchanged.

A digest-only subject is insufficient: the complete event must be recoverable from the attestation material.

## 5. Threat model and residual risks

| Risk | Control | Residual limitation |
|---|---|---|
| Registry/Witness PITR or deletion | External immutable attestation log with complete event envelope | Recovery depends on the public log and proof verification |
| Registry submits a forged event | Signer independently fetches and validates Witness event | Witness itself remains a trust boundary |
| Signer workflow compromise | Dedicated public repository, protected ref, pinned workflow identity and reviewed pin rotation | Repository governance is part of the trust root |
| Public event data exposure | Synthetic-only first publication; explicit schema allowlist; reject secrets and production identifiers | Published metadata cannot be recalled |
| Rekor outage or invalid proof | Keep operation pending and fail closed | Availability is not 100% |
| Cloudflare quota exhaustion | Measure account usage; retain pending state; no unanchored success | Account-wide limits can affect unrelated objects |
| Shared Cloudflare administrator | Separate Anchor control plane | Shared Registry/Witness account still has common-mode risk |

## 6. Atomic implementation gates

1. **D1 — Signer workflow contract:** schema, protected workflow identity, input boundary, authoritative Witness fetch, event validation, and no-publication validation mode. No attestation permission or public log write in D1.
2. **D2 — Synthetic Anchor proof:** one fabricated, non-sensitive event; add the minimum attestation permissions; publish exactly one attestation; retrieve the bundle/entry; independently verify signature, inclusion proof, signer identity and full event recovery. This is irreversible but is covered by the user's explicit approval for synthetic-only metadata. Do not use any real or Production event.
3. **D3 — Witness adapter:** SQLite implementation of idempotency, identity uniqueness, per-shard CAS, append log and pending-anchor state. Local tests only.
4. **D4 — Registry orchestration:** PREPARED → WITNESS_COMMITTED → ANCHORED → FINALIZED; no caller success before all proofs verify.
5. **D5 — Fault matrix:** before/after append timeout, duplicate dispatch, lost response, invalid bundle, wrong signer, Rekor outage, stale checkpoint, fork, quota exhaustion and archive recovery.
6. **D6 — Isolated Staging qualification:** only after D1–D5 are green and repository, credentials, account isolation and retention policy are approved. No Production.

## 7. Approval and execution boundaries

- **Approved:** one public transparency entry containing only a fabricated, non-sensitive synthetic event.
- **Not approved by that decision:** publishing real event metadata; creating a repository; provisioning credentials/secrets; creating Cloudflare resources; sharing the existing Cloudflare account; deploying or changing Production.
- **Repository placement:** still requires a decision. The existing Security Engine repository is private; the public Chat-gpt repository is not selected as the independent signer.
- **Witness account isolation:** still requires a decision before any Cloudflare resource creation.

No token, secret, public attestation, Worker, Durable Object namespace, repository, or cloud resource is created by this evaluation.


## Post-evaluation update — 2026-12-30

Following explicit user approval, a dedicated public signer repository has now been created: https://github.com/mohammadrezayaghoobi123-dev/master-brain-replay-signer.

- Repository visibility was verified as PUBLIC.
- D1 validation-only implementation is in Draft PR #1: https://github.com/mohammadrezayaghoobi123-dev/master-brain-replay-signer/pull/1.
- Exact D1 HEAD: f79d847378e8b19383c99bcbb3298778c1e1f0f7.
- D1 GitHub Actions run 52771486674: SUCCESS; tests and synthetic validation steps passed.
- Local Windows test run: 14/14 passed; synthetic validation PASS.
- D1 has contents:read only, no OIDC or attestation-write permission, no signing, no network Witness client, and no public log write.
- Only fabricated non-production fixture metadata is present in the public repository. No real event, key, token, or secret was published.

This supersedes the earlier repository-creation approval item. D2 still requires a separate reviewed change to the signer workflow and a fresh exact-head security review before the single approved synthetic event is published. Real or Production event metadata remains prohibited. No merge or deployment has occurred; anti_replay_status remains NOT_IMPLEMENTED.
