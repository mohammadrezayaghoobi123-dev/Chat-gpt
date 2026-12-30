# Replay Registry Witness / Anchor Provider Evaluation

**Phase:** D — provider and trust-boundary preflight.
**Status:** REVIEW REQUIRED — no provider resource has been created and no public attestation has been written.

## 1. Decision summary

**Recommended prototype topology:** Cloudflare SQLite-backed Durable Object as the transactional Witness, plus a dedicated protected GitHub Actions signer workflow in a purpose-built public repository, using GitHub Artifact Attestations and the Sigstore Public Good Instance as the independent Anchor.

This is a candidate architecture, not a production GO. A public signer repository is required for the public Sigstore transparency-log behavior on GitHub Free/Pro/Team. The existing `mohammadrezayaghoobi123-dev/master-brain-security-engine` repository was checked through GitHub metadata and is **PRIVATE**. It therefore cannot be treated as the public signer repository for this design on the current plan. No assumption is made that this repository can be made public.

The existing public `mohammadrezayaghoobi123-dev/Chat-gpt` repository is technically eligible for public Artifact Attestations, but using the Registry codebase itself as the independent signer would weaken control-plane separation. It is not selected by default.

**Decision still required:** explicitly authorize use of an independent public signer repository. A read-only GitHub inspection now finds `mohammadrezayaghoobi123-dev/master-brain-replay-signer` present and public, with Draft PR #1. Its creation/use approval is not established by this engineering record. This PR does not use or modify that repository, and no D2 workflow or public attestation is authorized here.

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
- Preferred isolation: a dedicated public signer repository, subject to explicit approval before it is used or modified.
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
- **Repository use:** still requires explicit approval. The existing Security Engine repository is private; the public Chat-gpt repository is not selected as the independent signer. A separate public repository is present, but remains outside this PR's execution scope.
- **Witness account isolation:** still requires a decision before any Cloudflare resource creation.

No token, secret, public attestation, Worker, Durable Object namespace, repository, or cloud resource is created by this evaluation.


## 8. Read-only repository observation — 2026-12-30

A read-only GitHub inspection found `mohammadrezayaghoobi123-dev/master-brain-replay-signer` with public visibility and an open Draft PR #1. This PR does not create, modify, merge, or rely on that repository. Its creation/use authorization is not established in this engineering record; do not treat its existence as approval to use it for D2.

The repository metadata reports `integration` as its default branch. Its README states that GitHub selected this branch when the repository was created empty and that the D1 implementation remains on a feature branch. This is an observed governance exception. Do not change its default branch, create a `main` branch, push implementation to `integration`, or alter its branch settings without explicit authorization.

Before any D2 work, separately review the signer's repository ownership, branch protection/rulesets, workflow provenance, exact D1 head, and approval to use the repository. No public log write, credential, secret, or cloud resource is created by this PR.
