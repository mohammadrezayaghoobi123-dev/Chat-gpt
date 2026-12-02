# Reconciliation Evidence v2 — Ed25519 Verifier-Only Key Contract

**Source integration:** Implemented on `main` via PR #530 (merge commit `9c32165521dcf96603bc97e230611da2c429302d`); clock behavior revalidated against `main@ae663263f875749a84030e5703c98e3e324c0a91`.
**Validation evidence:** Exact PR-head Connector CI passed (Node 190/190, Durable Object 102/102, `npm audit` 0 vulnerabilities, syntax checks, and Wrangler dry-runs for the default and Staging configurations). The post-merge Full History Secret Scan passed on the merge commit (5,826 commits scanned; no leaks found; merge-resolution scan complete). The scanner explicitly reports `NECESSITY_NOT_RUN: UNKNOWN` for historical allowlist necessity; no necessity PASS is claimed.
**Deployment status:** No Staging or Production deployment was performed; the post-deploy Staging smoke job was skipped.
**Date:** 2026-12-02
**Scope:** Ledger-side reconciliation evidence verification and Durable Object regression tests.
**Production status:** NOT APPROVED. No production or staging key, route, Worker binding, schema, lease, or deployment is changed.

## 1. Security objective

The Orchestrator Ledger must verify reconciliation authorizations without holding signing material. The Ledger receives only Ed25519 public keys. A separately governed issuer may hold the corresponding private key outside the Ledger trust boundary.

This changes the previous symmetric HMAC trust model. It does not create or operate the issuer, prove evidence truth, or authorize expired-lease recovery in a live environment.

## 2. Public-key configuration

The existing `LEDGER_RECONCILIATION_EVIDENCE_KEYS` configuration is a strict JSON map from KID to exactly one issuer and one raw Ed25519 public key:

```json
{
  "reconciliation-2026": {
    "issuer": "trusted-reconciliation-authority",
    "publicKey": "<canonical-unpadded-base64url-32-byte-public-key>"
  }
}
```

Rules:
- KIDs use the bounded identifier format already enforced by the Ledger.
- Each entry contains exactly `issuer` and `publicKey`; legacy `secret` entries are rejected.
- Public keys decode canonically to exactly 32 bytes.
- The configured issuer must also exist in `LEDGER_RECONCILIATION_EVIDENCE_ISSUERS`.
- Distinct KIDs cannot alias the same public key. Multiple KIDs may map to the same issuer for rotation, each with distinct public-key material.
- Unknown fields, malformed JSON, empty/oversized keysets, duplicate issuer allowlist values, and unsupported key formats fail closed.

The value contains public material only. Private signing keys must never be put in Worker variables, Worker secrets, source files, fixtures, logs, or the Ledger.

## 3. Signed evidence v2 contract

The envelope has an exact field allowlist and contains:
- `audience`: fixed to `orchestrator-ledger`
- `operation`: fixed to `reconcileExpiredLease`
- `tenantId` and `projectId`: bound to the authenticated Ledger request
- `taskId`, `previousOwnerId`, and `priorGeneration`: bound to the exact lease owner and generation being reconciled
- `evidenceId`, `issuer`, `issuedAt`, and `expiresAt`
- `signature`: `v2.<kid>.<canonical-base64url-ed25519-signature>`

The Ed25519 signature covers the canonical JSON claim set:
`v=2, audience, operation, tenantId, projectId, taskId, previousOwnerId, priorGeneration, evidenceId, issuer, issuedAt, expiresAt`.

The verifier rejects:
- v1 HMAC signatures and all secret-valued keyset entries;
- wrong audience, operation, issuer, tenant, project, task, previous owner, or prior generation;
- unknown/duplicate fields, non-canonical Base64URL, malformed/incorrect-length public keys or signatures;
- expired, overlong, or excessively future-dated evidence;
- unapproved issuers, mismatched KID-to-issuer mapping, and duplicate public-key aliases.

## 4. Atomicity boundary retained

Asynchronous Ed25519 verification occurs before the synchronous Durable Object transaction. The Ledger then revalidates the current task, tenant/project, previous lease owner, lease expiry and generation; checks the evidence ID has not been consumed; consumes the Worker assertion; inserts the consumed-evidence record; increments the lease generation and updates the lease; and synchronizes the claim-candidate projection within the existing SQLite transaction.

A rejected authorization must not consume evidence or mutate the lease. A successfully consumed evidence ID remains one-time even if an attacker re-signs a later envelope with a different prior generation.

## 5. Regression evidence required

The Durable Object suite covers:
- accepted public-key-only configuration and rejection of legacy HMAC keysets;
- matching issuer/KID acceptance and cross-issuer substitution rejection;
- duplicate public-key alias rejection;
- positive recovery with one-time evidence consumption and a single generation increment;
- replay, stale-generation renewal, tampered/non-canonical signatures, expiry, unapproved issuer, wrong audience/operation, and tenant/project scope substitution, and previous-owner substitution;
- persisted lease/evidence rows remain unchanged on rejected claims.

A test-generated private key is ephemeral test material only; it is not an issuer implementation or evidence of production key custody.

## 6. Explicitly unresolved production gates

This increment does not establish:
1. a separately governed TRA signer and private-key custody/rotation/revocation process;
2. evidence provenance, immutable source references, evidence digests, source independence, counter-evidence, policy version, or a falsifiable decision rationale;
3. a running Reconciliation Coordinator or an authorized runtime route that invokes the Ledger method;
4. fencing of every external side effect by current lease generation;
5. live Cloudflare configuration, secret/variable migration, Staging acceptance, deployed source-to-version provenance, rollback, or Production readiness;
6. an independently attested wall-clock source or a complete issuer/key startup-readiness gate. During preflight, `claimTask` verifies the Worker assertion and reconciliation evidence against the caller-supplied request timestamp; that timestamp is not written to the Ledger clock. After Ed25519 verification and evidence hashing complete, the final synchronous Durable Object transaction samples the Durable Object wall clock with `Date.now()`. It rejects when the persisted per-worker high-water mark is more than `LEDGER_CLOCK_BACKWARD_TOLERANCE_MS` ahead of that sample, then advances the high-water mark using only the sampled Durable Object time and the prior persisted value. The resulting effective time is used consistently for evidence expiry revalidation, Worker assertion consumption, lease-expiry checks, and the new lease timestamp. This closes the asynchronous verification/hash expiry window and prevents caller-supplied future timestamps from advancing the Ledger clock; it does not independently attest wall-clock integrity or protect against a compromised runtime clock.

The selected separation remains: TRA evaluates and signs, Coordinator gathers evidence and retries without lease-write authority, and Ledger alone performs the atomic lease-state mutation.

## 7. Merge and release decision

The verifier implementation and its five-file regression increment are merged into `main` through PR #530. Its exact pre-merge PR head passed Connector CI, dependency audit, Wrangler dry-runs, and the Full History Secret Scan. The post-merge history scan also completed with no leaks. These are source-integration and validation results, not Production approval.

The historical Gitleaks allowlist necessity analysis remains `UNKNOWN`: the independent full-coordinate oracle and reviewed 16-scan legacy allowlist matrix have not been implemented. The successful baseline and merge-resolution scans do not prove that every historical exception is necessary.

No Staging post-deploy smoke was executed, no Staging or Production deployment occurred, and no live secrets, variables, bindings, schema, routes, or keys were changed. Do not enable live reconciliation until the separate TRA signer and key custody/rotation/revocation, evidence provenance and counter-evidence, Coordinator reachability, external side-effect generation fencing, issuer/key readiness, clock trust, Staging acceptance, and rollback gates have independent evidence.
