# Replay Registry D1 — Signer Workflow Contract v1

**Status:** Contract-only / Draft. No workflow is enabled, no credentials are provisioned, and no attestation is emitted by D1.

## 1. Objective

Define a narrowly scoped signer workflow that can later anchor a single synthetic Replay Event v1 fixture in the Sigstore public transparency log. The signer is an independent verifier, not a generic signing oracle.

D1 must be safe to run in validation-only mode with no permission to mint OIDC tokens or write attestations.

## 2. Trust boundaries

- The caller may submit only an opaque `operation_id`; it cannot submit an event body, digest, identity tuple, shard, sequence, predecessor hash, or signer identity.
- The signer retrieves the authoritative event from the configured Witness endpoint using a separately authenticated read operation.
- The signer independently validates the exact Replay Event v1 schema, canonical bytes, event hash, sequence, predecessor, shard mapping, operation-ID binding, synthetic marker and policy allowlist.
- The signer refuses events not marked `synthetic=true` and `environment=non-production` during the initial qualification.
- The signer rejects any event containing actual user/tenant identifiers, real repository/workflow metadata unrelated to the synthetic fixture, credentials, tokens, private keys, or non-allowlisted fields.
- The signer never treats a successful HTTP response alone as proof of anchoring. Only verified Sigstore bundle and transparency inclusion evidence may move the operation to ANCHORED.

## 3. Workflow identity policy

The approved signer identity must be pinned as a tuple:

```text
repository = exact public repository full name
workflow_path = exact workflow file path
ref = exact protected branch or immutable tag policy
workflow_commit_sha = exact reviewed commit SHA
predicate_type = versioned Master Brain Replay Event URI
```

All fields are mandatory. Wildcards, branch-name-only trust, unpinned reusable workflows, and mutable third-party action tags are not acceptable. Action dependencies must be pinned to reviewed full commit SHAs with their upstream repository and version recorded.

A change to repository visibility, workflow path, protected ref, workflow commit, reusable workflow, action pin, or predicate schema is a trust-root change and requires a separate Draft PR, exact-SHA verification, and pin rotation review.

## 4. D1 validation-only workflow

D1 workflow permissions are deliberately limited to:

```yaml
permissions:
  contents: read
```

D1 must not include `id-token: write`, `attestations: write`, `artifact-metadata: write`, a Sigstore signing action, or a Rekor write client. It may:
- accept a bounded operation ID;
- retrieve a synthetic fixture from a local test fixture or approved test Witness;
- validate schema, canonical bytes, event hash, chain rules and policy;
- emit a redacted validation report containing pass/fail codes and the fixture hash only.

The validation report must never echo the full event body or secret-bearing request/response data.

## 5. D2-only publication permissions

The following permissions are prohibited in D1. A separate D2 commit may add only the minimum permissions required by the pinned GitHub Artifact Attestation action after review:

- `id-token: write`
- `attestations: write`
- `artifact-metadata: write` only if required by the selected action version and verified against its exact upstream documentation
- `contents: read`

No `contents: write`, `actions: write`, `packages: write`, `deployments: write`, `pull-requests: write`, or Cloudflare administration permissions.

D2 may publish exactly one synthetic fixture. It must not run on push, pull_request, schedule, or reusable workflow invocation. It must require an explicit manual dispatch on the pinned protected ref and must fail if the fixture is not the exact reviewed synthetic fixture hash.

## 6. Synthetic fixture policy

The D2 fixture must be deterministic and fabricated:
- namespace: fixed test-only namespace;
- operation ID: fixed test-only identifier meeting the Replay Event v1 minimum length;
- identity tuple: fabricated values with a `synthetic-` prefix;
- signer and key IDs: test-only labels, not real key material;
- record digest: SHA-256 of a fixed public test string;
- environment: `non-production`;
- synthetic marker: `true`.

The fixture must not embed actual user, tenant, organization, repository, workflow-run, production, or infrastructure identifiers. The published predicate must contain only the fields required to reconstruct and verify this synthetic event.

## 7. Required verification evidence

D2 is not complete unless all evidence is retained in the Draft PR:
1. Exact workflow repository, path, protected ref, workflow commit SHA and action commit pins.
2. Exact synthetic fixture SHA-256 and canonical event hash.
3. GitHub run ID and immutable run URL.
4. Sigstore bundle bytes or immutable bundle retrieval reference.
5. Fulcio certificate identity and issuer.
6. Rekor entry UUID/log index, integrated time, signed checkpoint and inclusion proof.
7. Independent bundle verification output.
8. Independent predicate-to-fixture equality result.
9. Independent signer identity pin verification.
10. Confirmation that no real event, token, secret, or Production identifier was included.

Any missing, ambiguous, stale, or mismatched item means NOT_COMPLETE and the Registry remains fail-closed.

## 8. Failure semantics

- Witness unavailable or authentication ambiguous: stop; no signing.
- Event not found or duplicate operation with changed request hash: reject.
- Schema/canonicalization/hash/shard/chain mismatch: reject and preserve evidence.
- Fixture not exact synthetic allowlist: reject.
- Sigstore/Rekor timeout, invalid bundle, wrong signer identity, missing inclusion proof, stale checkpoint or verification error: do not finalize; retain a retryable pending operation using the same operation ID.
- A lost workflow response must be reconciled by retrieving the existing attestation/run evidence; do not blindly publish a second entry.

## 9. Unresolved prerequisites

D1 does not choose or create the signer repository. Current repository metadata shows:
- `master-brain-security-engine` is private and cannot produce the public Sigstore transparency-log behavior on GitHub Free/Pro/Team.
- `Chat-gpt` is public but is not selected as the independent signer because it shares the Registry codebase trust domain.
- A dedicated public signer repository is the preferred isolation boundary, but its creation requires explicit approval.

D1 also does not provision or choose a Witness credential mechanism. No long-lived secret may be introduced by assumption. A separately reviewed, short-lived, audience-bound authentication design is required before live Witness reads.

## 10. Acceptance criteria

- Validation-only workflow has no OIDC or attestation-write permission.
- Caller cannot supply event content or digest.
- Event is fetched from authoritative Witness/test fixture and independently validated.
- Only exact synthetic event passes the initial policy.
- No network write to Sigstore/Rekor exists in D1.
- Workflow identity and action dependencies are pinned.
- Negative tests cover malformed event, altered digest, changed request hash, wrong shard, wrong predecessor, non-synthetic metadata, unapproved fields, missing Witness response, and ambiguous authentication.
- Draft PR only; no merge, deployment, Production change, or external resource creation.
