# Terminalization Security Review — Phase 02

**Status:** PARTIALLY_VERIFIED. No independent operational Witness verification is claimed.

## 1. Existing cryptographic components

- Directory Registry admission reservation assertions use Ed25519, canonical JSON, explicit issuer/audience/operation, exact claim validation, tenant/project/task/operation scope, key ID, key-status policy, and signature verification.
- The historical reservation verifier distinguishes active-key issuance from retained verify-only historical verification. This proves reservation assertion verification, not terminal effect verification.
- Security Engine PR #30 contains MBREG1 cross-language parity and CI evidence. Parity tests prove implementation consistency for the tested vectors; they do not prove a separate production witness, separate operator control, independent evidence collection, or terminal receipt issuance.
- Completion-review assertions are scoped to completion review; reconciliation evidence is scoped to lease reconciliation. Neither is a general external-effect attestation.

## 2. Five assurance dimensions

| Dimension | Evidence | Status |
|---|---|---|
| Cryptographic correctness | Existing Ed25519 reservation assertion tests and MBREG1 parity tests | PARTIALLY_VERIFIED for those protocols only |
| Runtime enforcement | TenantDirectory reservation verifier is called by reservation read path | VERIFIED for reservation only |
| Storage independence | No evidence of independent terminal receipt store or witness storage | UNVERIFIED |
| Failure-domain independence | No proven independent operator/control/source domain for terminal evidence | BLOCKED |
| Operational verification | No live independent terminal verifier run | UNVERIFIED |

## 3. Key management blockers

No dedicated terminal issuer identity, terminal key policy, rotation/revocation policy, or verifier deployment was identified. Reusing an admission, reservation, or completion-review key would collapse purpose separation and is rejected.

## 4. Attack classes

The RED-first Registry test targets acceptance of a generic `terminal:true` Directory status without a distinct ACK. Additional required attacks: signature substitution, unknown/revoked key, tenant/project/task/operation replay, stale claim generation, event revision rollback, duplicate/conflicting receipts, and receipt mutation/deletion.

No unexecuted attack is represented as an executed test.
