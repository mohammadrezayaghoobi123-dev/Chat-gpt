# Historical security incident: HMAC KID-to-Issuer binding (superseded)

**Status:** Historical record only; superseded by the Ed25519 verifier-only contract in [2026-12-02-reconciliation-ed25519-public-key-only.md](./2026-12-02-reconciliation-ed25519-public-key-only.md).  
**Current main audited:** `8c362b76f9ced21ce53bac3f7a9d036911afaf03`  
**Production status:** NOT APPROVED. No Worker deployment, secret rotation, schema change, or live lease recovery was performed.

## Why this record exists

An earlier HMAC-based reconciliation verifier allowed the key identifier (KID) and signed issuer string to be checked independently. Under a multi-key/multi-issuer configuration, a holder of one configured HMAC key could potentially sign an envelope naming another allowlisted issuer.

A focused historical test reproduced that substitution on the pre-Ed25519 implementation. The issue led to an explicit KID-to-issuer binding in the intermediate HMAC design, then the project moved to the stronger Ed25519 verifier-only model.

## Current disposition

The old HMAC configuration shape and remediation examples in this historical incident are **not a valid current configuration contract**. Do not create or rotate a live secret using the former `secret`-valued HMAC format.

Current main uses:
- Ed25519 public verification keys only in `LEDGER_RECONCILIATION_EVIDENCE_KEYS`;
- exactly one issuer bound to each KID;
- an independent allowlist in `LEDGER_RECONCILIATION_EVIDENCE_ISSUERS`;
- rejection of HMAC v1 signatures, secret-valued key entries, duplicate key aliases, and mismatched KID/issuer claims.

The canonical current configuration and signed claims are defined in [Reconciliation Evidence v2 — Ed25519 Verifier-Only Key Contract](./2026-12-02-reconciliation-ed25519-public-key-only.md).

## Residual production constraints

This migration fixes the historical cryptographic key/issuer separation issue at the Ledger verifier. It does not create an independent TRA signer, prove private-key custody, validate evidence truth/provenance, implement a Coordinator/runtime route, configure live Cloudflare evidence keys, or provide Staging/Production acceptance.

The Ledger-side positive path is source- and test-supported, but live reconciliation and Production use remain NOT APPROVED until the independent authority, evidence provenance, runtime wiring, external side-effect fencing, readiness, and rollback gates have evidence.
