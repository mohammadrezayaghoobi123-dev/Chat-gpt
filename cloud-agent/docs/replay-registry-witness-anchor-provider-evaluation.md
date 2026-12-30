# Replay Registry Witness / Anchor Provider Evaluation

**Phase:** D — provider and trust-boundary preflight only.
**Status:** RECOMMENDATION FOR REVIEW — no provider resource has been created and no public attestation has been written.

## 1. Decision summary

**Recommended prototype:** Cloudflare SQLite-backed Durable Object as the transactional Witness, plus a dedicated GitHub Actions signer workflow using GitHub Artifact Attestations and the Sigstore Public Good Instance as the independent Anchor.

This is the strongest currently evidenced low-cost candidate because:
- Cloudflare Durable Objects are available on Workers Free with SQLite storage.
- Public GitHub repositories can generate Artifact Attestations on current GitHub plans.
- Public-repository attestations use the Sigstore Public Good Instance; GitHub stores a bundle and writes it to a publicly readable immutable transparency log.
- The signing workflow receives a short-lived Sigstore signing certificate through OIDC; no long-lived private signing key needs to be stored in the Registry Worker.
- Rekor exposes append, retrieval-by-UUID, and inclusion-proof APIs.

**Important boundary:** this is a prototype recommendation, not a production GO. The public log is irreversible and publicly readable. The full event payload contains workflow and repository metadata. No synthetic event will be written to the public log until the user explicitly approves that irreversible public write.

## 2. Candidate topology

```text
Replay Registry Worker / Durable Object
  - validates the trusted caller
  - persists PREPARED intent
  - calls Witness append
  - remains RECOVERY_REQUIRED until external anchor evidence verifies
                 |
                 v
Cloudflare Witness Durable Object (SQLite)
  - operation-ID idempotency
  - first-consumption identity binding
  - per-shard CAS sequence and hash chain
  - complete local append log
  - read-only event retrieval for the signer
                 |
                 v
Dedicated protected GitHub Actions signer workflow
  - fetches the authoritative event from Witness by operation ID
  - validates event hash, sequence, predecessor, shard map and policy
  - creates a custom in-toto/Sigstore attestation using OIDC
                 |
                 v
Sigstore Public Good Instance / Rekor
  - immutable public transparency entry
  - signed entry timestamp and inclusion proof
  - publicly retrievable full attestation body
                 |
                 v
Witness finalizes only after the attestation and inclusion evidence verify
                 |
                 v
Registry verifies the same evidence, applies local projection, then may respond
```

The GitHub workflow must fetch the event from Witness; it must not blindly sign arbitrary event JSON supplied by a caller or dispatch payload. Its signer identity is pinned by repository, workflow path, protected ref, and approved commit SHA. A change to that signer identity is a trust-root change and requires a separately reviewed pin update.

## 3. Evidence and platform constraints

### Cloudflare Durable Objects as Witness

The current Cloudflare pricing documentation states:
- Durable Objects are available on Workers Free and Workers Paid.
- Workers Free supports SQLite-backed Durable Objects only.
- Workers Free includes 100,000 Durable Object requests/day and 13,000 GB-s/day.
- SQLite free allowances are 5 million rows read/day, 100,000 rows written/day, and 5 GB total stored data.
- Exceeding a free limit can make further operations fail. Exceeding daily row-read or row-write limits can prevent SQLite-backed objects in the account from starting until the daily reset at 00:00 UTC.

This is sufficient for a low-volume Staging prototype, but the quota is account-wide and existing account usage has not yet been measured. The Witness must return fail-closed errors when limits are exhausted; it must never fall back to an unanchored local success.

Official source: https://developers.cloudflare.com/durable-objects/platform/pricing/

### GitHub Artifact Attestations as Anchor

GitHub's current documentation states:
- Artifact Attestations are available on current GitHub plans.
- On GitHub Free, Pro, and Team, they are available for public repositories; private/internal repositories require GitHub Enterprise Cloud.
- Public-repository attestations use the Sigstore Public Good Instance. A bundle is stored with GitHub and written to an immutable transparency log that is publicly readable.
- Attestations are cryptographically signed and include repository, workflow, environment, commit SHA, triggering event and OIDC identity information.
- The workflow uses OIDC and the `actions/attest` action. Standard permissions include `id-token: write`, `attestations: write`, and `contents: read`.
- Custom predicates are supported by the `actions/attest` action. The proposed predicate would contain the complete canonical Replay Registry event envelope; the subject digest would bind the event hash.

**Repository visibility is a hard gate.** If the signer repository becomes private, GitHub uses its private Sigstore instance, which does not provide the public transparency log required by this design. The signer repository must remain public for this Anchor choice.

Official sources:
- https://docs.github.com/en/actions/concepts/security/artifact-attestations
- https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations
- https://github.com/actions/attest

### Rekor transparency properties

Sigstore documents its public Rekor instance as having a 99.5% availability SLO. Rekor is an append-only, verifiable transparency log; its API supports creating entries, retrieving entries by UUID, and retrieving the information needed to verify inclusion proofs.

The 99.5% SLO is not a guarantee of uninterrupted availability. Any outage, timeout, invalid proof, or stale checkpoint leaves the operation pending and fail-closed. No successful consume response may be returned before the entry and proof are verified.

Official sources:
- https://docs.sigstore.dev/logging/overview/
- https://github.com/sigstore/rekor/blob/main/openapi.yaml

## 4. Event representation and verification contract

The prototype should create one attestation per accepted Witness event.

- **Subject:** the SHA-256 digest of the canonical event envelope.
- **Predicate type:** a versioned URI for the Master Brain Replay Registry event schema.
- **Predicate body:** the complete event envelope, including namespace, shard-map version, shard ID, epoch, sequence, previous-event hash, operation ID, identity tuple, record digest, outcome, signer ID and key ID.
- **Signer identity:** the exact GitHub repository, workflow path, protected ref and approved workflow commit SHA.
- **Transparency evidence:** Sigstore bundle, Rekor entry UUID/index, signed entry timestamp, inclusion proof, root hash and signed checkpoint.

The verifier must check all of the following before finalization:
1. Sigstore bundle signature and certificate chain against the trusted Sigstore root.
2. Certificate identity matches the pinned signer workflow and approved commit/ref policy.
3. Attestation subject digest equals the canonical event hash.
4. Predicate payload is byte-for-byte/canonicalization-equivalent to the event being finalized.
5. Rekor inclusion proof and signed checkpoint verify.
6. Event sequence, predecessor hash, epoch, shard-map version and identity-derived shard assignment are valid.
7. The same operation ID has not been finalized with a different logical request hash.

The full event body must be recoverable from the attestation/transparency entry. A digest-only subject with no recoverable event payload is insufficient for the Recovery objective.

## 5. Threat model and residual risks

| Risk | Control | Residual limitation |
|---|---|---|
| Registry/DO PITR or deletion | External immutable attestation log with full event payload and per-shard chain | Recovery depends on the public log and successful proof verification |
| Cloudflare account compromise | Signer and public Anchor are in a separate GitHub/Sigstore control plane | If Registry and Witness share one Cloudflare account, that account can still disrupt both local services; the Anchor must reconstruct them |
| Malicious or compromised Worker submits an event | Signer workflow independently fetches and validates the Witness event; signer identity is pinned | Signer workflow code and its branch protection become part of the trust root |
| GitHub signer repository becomes private | Explicit visibility check and fail-closed readiness gate | Public event metadata remains publicly visible and cannot be recalled |
| Sigstore/Rekor outage | Keep operation pending; retry same operation ID; no success response | Published public Rekor SLO is 99.5%, not 100% |
| Free Cloudflare quota exhausted | Monitor usage; reject new writes; retain pending intents | Account-wide limits may be shared with existing Workers and Durable Objects |
| Public event data exposure | Publish only approved non-secret identity/digest metadata; never include tokens or credentials | Event identity/run metadata is permanently public once anchored |
| Signer workflow change | Pin repository, workflow path, protected ref and exact approved commit SHA | Pin rotation requires a separate reviewed trust-root update |

## 6. Alternatives considered

### Direct Rekor API with a self-managed signing key

Rekor's API directly supports signed entries and inclusion proofs. This would avoid the GitHub Artifact Attestation abstraction, but it introduces private-key custody, rotation, revocation and runtime compatibility work. It is not the preferred first prototype because the GitHub public-repository flow already provides a short-lived OIDC-based Sigstore certificate.

### Separate Cloudflare account for Witness

This gives better account-level isolation from the existing Registry account. Durable Objects are available on the Free plan, but the card requirement for creating another Cloudflare account has not been verified. This is a stronger variant if a separate account is available; it is not assumed.

### Self-hosted Rekor

Not recommended for the no-capital prototype: it would require independent infrastructure, operations, storage, monitoring and key management, while removing the benefit of the public independent log.

## 7. Atomic implementation gates

No Phase D code or external resource is authorized by this evaluation. After explicit approval, the work should be split into separate Draft PRs:

1. **D1 — Signer workflow contract:** protected public workflow, custom predicate schema, exact signer identity and permissions. No public log write.
2. **D2 — Synthetic Anchor proof:** one non-sensitive synthetic event; generate an attestation; retrieve the bundle/entry; independently verify the signature, inclusion proof, full event recovery and signer identity. This step creates an irreversible public transparency entry and requires explicit approval immediately before execution.
3. **D3 — Witness adapter:** Cloudflare SQLite implementation of operation idempotency, identity uniqueness, per-shard CAS, append log and pending-anchor state. Local tests only.
4. **D4 — Registry orchestration:** PREPARED → WITNESS_COMMITTED → ANCHORED → FINALIZED; no caller success before all proofs verify.
5. **D5 — Fault matrix:** timeout before/after append, duplicate dispatch, lost response, invalid bundle, wrong signer, Rekor outage, stale checkpoint, fork, quota exhaustion and full archive recovery.
6. **D6 — Isolated Staging qualification:** only after D1–D5 are green and credentials/visibility/retention policy are approved. No Production.

## 8. Open approvals

Before any external write or resource creation, confirm:
- Whether the full event metadata may be published permanently to a public transparency log.
- Whether the signer workflow may live in the existing public `master-brain-security-engine` repository, or must be a separate public repository.
- Whether the Witness may initially share the existing Cloudflare account with the Registry, accepting the documented shared-admin residual risk, or must use a separate account.

No token, secret, public attestation, Worker, Durable Object namespace, repository, or cloud resource was created by this evaluation.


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
