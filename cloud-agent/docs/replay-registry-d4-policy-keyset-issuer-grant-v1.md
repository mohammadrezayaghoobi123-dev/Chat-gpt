# Replay Registry D4 Policy-Keyset Issuer Grant v1

**Status:** Policy-authorized issuer grant and single-artifact verification composition. This is not a D4 provider qualification result.
**Compatibility:** Consumes D4 manifest schema version 2, Replay Registry keyset checkpoint version 2, and D4 artifact-signature contract version 1.

## 1. Trust chain

The composed verifier performs these operations in order:

1. Verify the raw keyset checkpoint against an independently provisioned bootstrap root and the caller-supplied previous high-water state.
2. Resolve exactly one POLICY key from that verified keyset by policy_key_id and policy_key_epoch. The POLICY key must be active at grant issuance and at trusted_now_ms.
3. Verify the issuer grant signature using that POLICY key.
4. Require the grant issuer_domain_id and authority_role to match one declared domain in the structurally validated D4 manifest.
5. Require the grant to bind to the exact verified keyset authority_id, keyset_epoch, and keyset_checkpoint_hash.
6. Construct the trusted issuer record from the verified grant and verify the artifact content and Ed25519 signature using the D4 Artifact Signature Verification v1 contract.

The issuer signing key may belong to an external domain, including a third-domain observer or consumer. The POLICY key authorizes the issuer key and its evidence-kind scope; the external issuer signs its own evidence artifact.

## 2. Issuer grant core

The grant core contains exactly:

- schema_version = integer 1;
- authority_id;
- keyset_epoch;
- keyset_checkpoint_hash;
- issuer_domain_id;
- authority_role;
- key_id;
- algorithm = Ed25519;
- public_key (raw 32-byte Ed25519 public key, canonical unpadded base64url);
- key_epoch;
- activated_at_ms;
- revoked_at_ms (zero means not revoked);
- allowed_kinds (unique evidence-kind identifiers);
- issued_at_ms;
- expires_at_ms;
- policy_key_id;
- policy_key_epoch.

The issuer grant envelope contains exactly grant_core and signature. The signature is canonical unpadded base64url encoding of 64 Ed25519 signature bytes.

The grant signature message is:

UTF8("MASTER-BRAIN-D4-ISSUER-GRANT-SIGNATURE-V1\0") concatenated with SHA-256(UTF8(JCS_NFC(grant_core))).

The grant MUST bind to the exact verified keyset checkpoint hash, not merely to a keyset epoch number. A stale or forked keyset, missing POLICY key, mismatched domain role, invalid signature, expired grant, or revoked issuer key fails closed.

## 3. Validity and artifact composition

The POLICY key must be valid at grant issuance and at trusted_now_ms. The issuer key must be activated no later than grant issuance and must not be revoked at trusted_now_ms. The grant must satisfy issued_at_ms <= trusted_now_ms < expires_at_ms.

The artifact issuer domain must equal the grant issuer domain. Artifact issuance must not precede grant issuance, and artifact expiry must not exceed grant expiry. The artifact verifier then checks content hash, allowed evidence kind, issuer/key identity, artifact validity, key revocation, and the artifact's own Ed25519 signature.

The composed result ARTIFACT_VERIFIED applies to one artifact and one verified grant only. It MUST NOT be interpreted as provider qualification, independent administration, effective IAM separation, immutable retention, recovery proof, or deployment authorization.

## 4. Persistence and explicit non-goals

The caller MUST durably and atomically persist the returned keyset high-water state before accepting a successor checkpoint. The persisted state includes `bootstrap_root_key_id` and `bootstrap_root_digest`, where the digest is domain-separated SHA-256 over the canonical NFC tuple `(authority_id, signer_id, key_id, key_epoch, public_key)` under `MASTER-BRAIN-REPLAY-KEYSET-BOOTSTRAP-ROOT-V2`. Every successor and exact retry MUST match both fields; a bootstrap key-ID or public-key substitution fails closed. The third-domain Keyset observation MUST publish the same root key ID and digest, and reconciliation quarantines any mismatch. Legacy high-water snapshots without these root fields are rejected; migration requires replaying the signed Keyset history from genesis under an independently provisioned bootstrap root. No in-place state upgrade or automatic root rotation is supported. The helper does not maintain a per-issuer grant high-water or serial. To enforce grant supersession and revocation, the caller MUST either advance the keyset epoch and reject grants not bound to the current checkpoint, or maintain durable per-issuer grant high-water and reject stale grants. Without one of these caller-owned controls, an older still-valid grant under the same keyset checkpoint cannot be known to have been superseded. This helper does not persist high-water state, authenticate bootstrap-root provisioning, provide trusted-time provenance, fetch artifacts, contact provider APIs, evaluate inherited IAM, inspect break-glass/support/backup access, verify HSM/KMS custody, or run operational retention/recovery/concurrency drills.

The bootstrap root and trusted clock must be independently provisioned. The Ed25519 verifier callback must be a correct cryptographic implementation. No private key, credential, access token, or raw identity attribute is accepted or stored by this contract.
