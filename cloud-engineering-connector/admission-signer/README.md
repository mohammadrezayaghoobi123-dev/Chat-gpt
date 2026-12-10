# Admission Signer Task Admission Key Contract

## Purpose separation

The Admission Signer has two cryptographic responsibilities with separate key material:

- Tenant execution permits continue to use tenant-bound Ed25519 key envelopes, encrypted under `ADMISSION_SIGNER_MASTER_KEYS`.
- Task Admission grants use a dedicated Ed25519 keypair loaded from `ADMISSION_SIGNER_TASK_ADMISSION_KEYSET`.

Do not reuse a tenant execution signing key, an execution-key envelope, the envelope wrapping key, the TenantDirectory HMAC assertion key, or any Ledger worker assertion key for Task Admission signing.

## Task Admission keyset secret

`ADMISSION_SIGNER_TASK_ADMISSION_KEYSET` is a Worker secret containing one JSON object with exactly these properties:

- `activeKeyId`: the key ID used for new Task Admission signatures.
- `privateKey`: the active Ed25519 private JWK, with exactly `kty`, `crv`, `x`, and `d`.
- `publicKeys`: a map of one to four key IDs to public Ed25519 JWKs, each with exactly `kty`, `crv`, and `x`.

The private key must remain inside the Admission Signer secret. The active private JWK's `x` value must match the public JWK for `activeKeyId`. Key IDs must match the Ledger's bounded `kid` syntax. All JWK coordinates must be canonical unpadded base64url encodings of exactly 32 bytes.

This repository change does not create, display, read, or write a production secret. The secret must be provisioned separately for each environment under an independently reviewed key-management procedure.

## Internal service contract

### Sign one Task Admission message

`POST /internal/v1/task-admission/sign`

The request contains exactly:

- `tenantId`, `projectId`, `taskId`, and `keyId`
- `signingInput`: the three-segment canonical input `ad1.<kid>.<base64url-payload>`
- `requestDigest`: SHA-256 of the canonical Task Admission claims object
- `messageDigest`: SHA-256 of the exact UTF-8 `signingInput`
- `assertion`: a short-lived TenantDirectory HMAC assertion for the distinct `signTaskAdmissionGrant` operation

The Signer parses the claims before signing and requires their tenant, project, task, and key ID to match the request. It independently enforces the five-minute maximum grant lifetime, rejects expired grants, and limits future issue-time skew to 30 seconds. It recomputes both digests, verifies the TenantDirectory assertion against the same immutable scope, and signs only with the active Task Admission private key. The returned signature is Ed25519 encoded as unpadded base64url (the same encoding used by the final token). The caller appends the returned signature as the fourth segment of the `ad1` token.

### Obtain public verification keys

`GET /internal/v1/task-admission/keys`

Returns a map of public JWKs in the exact shape accepted by `verifyTaskAdmissionGrant`. Private `d` material is never included. The response sets `Cache-Control: no-store` and exposes the active key ID through the non-secret `x-task-admission-active-kid` response header. This lets TenantDirectory discover the key ID from the same immutable keyset response instead of duplicating configuration. This route is intended for the existing Cloudflare Service Binding; the signer Worker has `workers_dev = false`.

## Rotation and retirement

To rotate the Task Admission key:

1. Generate a new Ed25519 keypair outside the application runtime using the approved secret-management process.
2. Update the environment's `activeKeyId` and `privateKey` to the new pair.
3. Keep the prior public JWK in `publicKeys` while previously issued grants may still be valid.
4. Remove a retired public JWK only after the maximum Task Admission grant lifetime (currently 300 seconds), clock-skew allowance, and the consuming Ledger's documented propagation/cache interval have elapsed.

Only one private signing JWK is accepted by the keyset. The public ring is capped at four entries. An unknown, retired, malformed, or mismatched key fails closed. Staging and default environments must use independent keypairs.

## Integration status and limits

This phase implements only the Signer-side cryptographic contract and its tests. It does not yet:

- issue grants from TenantDirectory after an authoritative membership/policy decision;
- add a Scheduler-to-TenantDirectory-to-Ledger task-creation call path;
- synchronize the public key map into Ledger's current `ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS` verifier configuration;
- configure secrets, deploy Workers, or verify deployed service bindings.

Consequently, a passing test in this directory is not evidence that Task Admission is operational across TenantDirectory, Scheduler, and Ledger. Those are separate integration phases requiring exact-head tests, stale-policy/membership race coverage, rotation/revocation coverage, and an end-to-end Ledger acceptance test.
