# Platform Admission Key and Trust Contract

## Scope and status

This contract describes the source-level trust boundary implemented by the isolated integration candidate. It is not evidence that Cloudflare secrets, bindings, or deployments are provisioned.

Candidate source baseline: PR #599 HEAD `09466508d025ac3cc3ec6558e83f19872274cc3d`, reconciled on the candidate branch with PR #605 HEAD `971f5b0216756d11b21d512471659a5b764119fa`.

## Independent proof chain

| Proof | Issuer | Audience | Signing authority | Verifier |
|---|---|---|---|---|
| Scheduler Assertion | `platform-scheduler` | `platform-admission-signer` | Scheduler Worker scheduled handler | Directory Signer and Platform Signer |
| Directory Policy Receipt | `tenant-directory` | `platform-admission-signer` | Directory Signer after current TenantDirectory authorization | Platform Signer |
| Admission Grant | `platform-admission-signer` | `orchestrator-ledger` | Platform Signer | Orchestrator Ledger |

The Scheduler HTTP intake route cannot mint Scheduler Assertions. The Directory Signer must verify the Scheduler proof and independently query current shared TenantDirectory membership and policy. The Platform Signer verifies both proofs before issuing a Grant. The Ledger verifies the Grant, its exact request digest, both proof digests, expiry, replay state, and signer keyset version.

## Identity and tenant-selection boundary

The current MCP Worker authenticates requests as `service:shared-mcp-bearer`. This is a shared service principal, not a human identity. The caller-supplied tenant ID is only a selector: `resolveTenantContext` and the Directory Signer must verify that this service principal has current membership in the selected shared TenantDirectory tenant and that project policy permits the requested action.

This design provides service-level tenant authorization, not per-human attribution. Do not describe the shared bearer as a human user or claim per-user audit. Per-human identity requires an upstream authenticated issuer/subject that is distinct per user and is carried through the TenantDirectory membership check.

## Key custody and configuration names

| Trust domain | Private key configuration | Public key configuration | Status/version configuration |
|---|---|---|---|
| Scheduler | `PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS` | `PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS` | `PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID`, `PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS`, `PLATFORM_ADMISSION_SCHEDULER_KEYSET_VERSION` |
| Directory Signer | `PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS` | `PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS` | `PLATFORM_ADMISSION_DIRECTORY_ACTIVE_KID`, `PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS`, `PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION` |
| Platform Signer | `PLATFORM_ADMISSION_SIGNER_PRIVATE_KEYS` | `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS` | `PLATFORM_ADMISSION_SIGNER_ACTIVE_KID`, `PLATFORM_ADMISSION_SIGNER_KEY_STATUS`, `PLATFORM_ADMISSION_SIGNER_KEYSET_VERSION` |
| Ledger verification | None | `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS` | `ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS`, `ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION` |

The Platform Signer additionally receives Scheduler and Directory public keysets and their status/version records. The Ledger must never receive Platform Signer private key material. The MCP Worker must never receive Scheduler, Directory Signer, or Platform Signer private signing keys.

## Rotation and revocation invariants

1. Every key has a stable key ID and an explicit status.
2. New key material is introduced with a strictly higher keyset version.
3. A keyset version is immutable: reusing the same version with a different public-key/status fingerprint is rejected.
4. The Ledger persists the highest accepted Platform Signer keyset version and fingerprint in `orchestrator_admission_keyset_state`.
5. Lower keyset versions are rejected after a higher version has been accepted.
6. Retiring a key must respect its verification-only grace period and all unexpired Grants it signed.
7. Revoked or expired keys cannot issue new proofs or Grants.
8. Emergency compromise replacement must advance the keyset version and invalidate the compromised key without silently rewriting historical receipts.
9. Private keys are never accepted from request bodies or client-provided keysets.

## Atomicity and replay

- Scheduler intent leases fence proof creation, Grant issuance, completion, and release.
- The Platform Signer uses a durable issuance registry to make JTI issuance replay-safe and idempotent.
- The Ledger writes Task, immutable Admission Receipt, Claim Candidate, Outbox event, and monotonic keyset state in one synchronous transaction.
- A failed SQL write must roll back all writes in that transaction.
- Receipt records retain the signer keyset version so later audits can identify the trust epoch that authorized the Task.

## Required negative tests

- Forged, expired, wrong-audience, wrong-issuer, or replayed Scheduler proof.
- Directory receipt with wrong tenant, project, principal, policy epoch, request digest, or membership version.
- Revoked, verify-only, expired, or unknown keys.
- Keyset version rollback or same-version fingerprint substitution.
- Duplicate JTI, duplicate admission ID, and concurrent duplicate issuance.
- Grant replay across Task, tenant, project, idempotency key, or input hash.
- Persistence failure after Grant validation but before the full Task/Receipt/Claim/Outbox transaction commits.
- Membership revocation or authorization epoch change between proof creation and Ledger consumption.

## Unknown runtime facts

The following remain UNKNOWN until a separately authorized read-only Cloudflare configuration audit is performed:
- Whether all named secrets exist in the intended Worker environments.
- Whether secret values match across the required signing and verification authorities.
- Whether live Worker names and Service/DO bindings match the checked-in Wrangler files.
- Whether Durable Object namespaces have the expected class and migration history.
- Whether deployed versions match the candidate SHA.

No secret values are included in this document.
