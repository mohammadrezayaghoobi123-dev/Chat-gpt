# Replay Registry D4 Artifact Signature Verification v1

**Status:** Provider-neutral single-artifact verification contract. This is not a D4 qualification result.
**Manifest compatibility:** Consumes D4 manifest schema version 2. The artifact-signature contract has its own schema version 1.

## 1. Inputs and trust boundary

The verifier consumes one artifact descriptor from a structurally validated D4 manifest, the exact artifact bytes fetched through immutable_locator, the signature envelope fetched through signature_ref, an independently provisioned issuer trust record, and a trusted current-time value.

The signature envelope contains exactly key_id and signature. The signature is canonical unpadded base64url encoding of 64 Ed25519 signature bytes.

The trust record contains exactly issuer_domain_id, key_id, algorithm, public_key, activated_at_ms, revoked_at_ms, and allowed_kinds. algorithm is Ed25519; public_key is canonical unpadded base64url encoding of the 32-byte raw Ed25519 public key; revoked_at_ms equal to zero means not revoked; allowed_kinds is a unique list of evidence kinds.

For the policy-authorized path, use the composed [D4 Policy-Keyset Issuer Grant v1](replay-registry-d4-policy-keyset-issuer-grant-v1.md) verifier. It derives this trust record from a verified keyset and a POLICY-signed grant rather than accepting the issuer trust record directly from the evidence producer.

The trust record MUST come from an independently provisioned trust store or authenticated key-authority channel. It MUST NOT be copied from the manifest or accepted solely because the artifact issuer supplied it. This verifier does not authenticate the trust-store provisioning process.

## 2. Signed core and exact preimage

The signed core contains exactly these fields:

- schema_version = integer 1;
- qualification_id;
- artifact_id;
- kind;
- issuer_domain_id;
- sha256;
- immutable_locator;
- signature_ref;
- issued_at_ms;
- expires_at_ms;
- key_id.

Canonicalize this object using the existing JCS_NFC profile (NFC strings and UTF-16 code-unit member ordering). Compute core_digest = SHA-256(UTF8(canonical_json)).

The exact Ed25519 message is:

UTF8("MASTER-BRAIN-D4-EVIDENCE-ARTIFACT-SIGNATURE-V1\0") concatenated with the 32 raw bytes of core_digest.

No JSON wrapper, newline, hex encoding, or additional prefix is permitted.

## 3. Verification order and fail-closed outcomes

1. Require the issuer domain to be among the manifest's declared unique domain_id values.
2. Require the trusted issuer record's domain and key IDs to equal the artifact issuer and signature-envelope key IDs.
3. Require the evidence kind to appear in the trusted issuer's allowed_kinds.
4. Require issued_at_ms <= trusted_now_ms < expires_at_ms.
5. Require the key to have been activated no later than artifact issuance and not yet revoked at artifact issuance.
6. Reject a key that is revoked at trusted_now_ms, including artifacts signed before revocation. This conservative rule avoids trusting issuer-supplied historical timestamps without a separate trusted timestamp attestation.
7. Recompute SHA-256 over the fetched artifact bytes and require exact equality with the descriptor's sha256.
8. Pass raw public-key bytes, signature bytes, and the exact preimage to the caller-supplied Ed25519 verifier. Only the literal boolean true accepts. A false result is a cryptographic rejection; exceptions or non-boolean results are UNKNOWN.

ARTIFACT_VERIFIED means one artifact passed content, issuer-policy, time, and signature checks. It MUST NOT be interpreted as D4 qualification, provider independence, IAM separation, immutable retention, recovery proof, or permission to deploy.

## 4. Explicit non-goals

This provider-neutral core does not fetch URLs, contact cloud APIs, provision keys, authenticate the trust-store source, evaluate inherited IAM, inspect break-glass/support/backup principals, verify HSM/KMS custody, establish trusted time, or perform retention/recovery/concurrency drills. The caller owns secure artifact retrieval, trusted-clock provenance, trust-store provisioning, and a cryptographically correct Ed25519 implementation, including HSM/KMS-backed implementations where required.

No private key, credential, access token, or raw identity attribute is accepted or stored by this contract.
