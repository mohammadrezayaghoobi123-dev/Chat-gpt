# Reconciliation Evidence KID-to-Issuer Binding

**Status:** Implemented on an isolated candidate branch; exact-head CI pending.
**Scope:** Ledger-side evidence-verifier configuration and regression tests only.
**Production status:** NOT APPROVED. No Worker deployment, secret rotation, schema change, or live lease recovery was performed.

## Hostile finding

The previous verifier resolved a configured KID to an HMAC secret and independently checked whether the envelope's issuer string appeared in an issuer allowlist. It did not bind the selected KID to that issuer. When two keys and two issuer names were configured, a holder of key A could sign claims naming issuer B and pass both independent checks.

A focused test reproduced the issue on the previous exact main SHA:
- One test failed, 79 passed.
- The Ledger returned `claimed: true` for an envelope signed with the key assigned to the first issuer but naming a second allowlisted issuer.
- The test also verified the invalid envelope had not been rejected before mutation; the lease was actually reassigned.

## Repair

The value schema for `LEDGER_RECONCILIATION_EVIDENCE_KEYS` is now a strict map from KID to an object containing exactly:
- `issuer`: the one issuer identity allowed to use that KID.
- `secret`: the hexadecimal HMAC secret.

The verifier:
1. Rejects legacy string-valued key entries and malformed objects.
2. Rejects unknown properties and malformed KID, issuer, or secret values.
3. Requires every configured key's issuer to appear in the existing issuer allowlist.
4. Rejects duplicate secret material across distinct KIDs so one key cannot be aliased under multiple issuer identities.
5. Resolves the envelope's KID and compares the mapped issuer to the signed issuer claim before verifying the HMAC.
5. Retains the existing strict claim schema, canonical JSON payload, canonical Base64URL check, HMAC verification, task binding, expiry checks, and one-time Ledger consumption.

Multiple KIDs may map to the same issuer to support controlled key rotation. One KID cannot map to multiple issuers.

## Required configuration migration

The previous string-valued format is rejected fail-closed. Before any future deployment, the operator must review the real Cloudflare secret value and explicitly rotate/rewrite it in the new form. Example with synthetic values only:

```json
{
  "reconciliation-key-2026": {
    "issuer": "trusted-reconciliation-authority",
    "secret": "<64-to-128-lowercase-hex-characters>"
  }
}
```

The existing `LEDGER_RECONCILIATION_EVIDENCE_ISSUERS` remains an independent allowlist. A key mapped to an issuer outside that allowlist makes configuration validation fail. This repository change does not inspect or change dashboard secrets.

## Regression coverage

- Valid key/issuer pair: accepted and consumes the evidence once.
- A valid MAC from KID A claiming allowlisted issuer B: rejected; lease generation and evidence table remain unchanged.
- The same second issuer with its own correctly bound KID: accepted.
- Legacy unbound key-set format: configuration validation returns false.
- Key-set whose mapped issuer is absent from the allowlist: configuration validation returns false.
- Distinct KIDs with identical secret material: configuration validation returns false.
- Existing wrong issuer, altered generation, tampered MAC, non-canonical Base64URL pad bits, expired evidence, one-time replay, and stale lease-generation fencing tests remain in the suite.

## Residual limitations

This change closes the KID-to-issuer substitution gap only. It does not establish:
- Independent private-key custody or a public-key-only Ledger verifier.
- Evidence provenance, source independence, counter-evidence, policy version, audience, operation, or signed tenant/project scope in the evidence envelope.
- A running Trusted Reconciliation Authority or Coordinator route.
- External side-effect fencing across tools and downstream systems.
- Production/staging key configuration, deployment, or live recovery readiness.

The selected A+B+C authority separation remains the required production architecture. Production recovery stays disabled/unapproved until those independent controls are designed, implemented, and verified.
