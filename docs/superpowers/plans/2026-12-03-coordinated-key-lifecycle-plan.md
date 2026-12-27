# Coordinated Key Lifecycle Implementation Plan

**Status:** Owner-approved design C; implementation in an isolated PR dependent on PR #557.
**Base:** PR #557 exact head `b32a6f4a0385a75dc323265b1957dd6fb82b4559`.
**Release:** No merge, secrets, Cloudflare resource changes, deployment, live migration, or Production operation.

## Architecture

Use three independent key authorities with one coordinated lifecycle contract:
- TenantDirectory owns per-tenant Ed25519 public-key metadata and lifecycle state.
- Admission Signer owns encrypted private-key envelopes and master wrapping-key use.
- TenantDirectory-to-Signer assertions use a distinct HMAC key ring with bounded overlap.

No component receives raw key material belonging to another authority. Lifecycle events are append-only and contain identifiers, state transitions, timestamps, actor/operation IDs and non-secret digests only.

## State and invariants

### Ed25519
- Exactly one active signing key per tenant.
- Rotation is idempotent and uses a stable rotation operation ID.
- New key provisioning must complete before activation.
- Activation atomically changes old active -> verify_only and new provisioning -> active.
- verify_only keys are verification-only; revoked keys never become active again.
- Revocation is explicit and audited; no implicit replacement during ordinary claim.
- In-flight signer responses are revalidated against current key state before a Permit is returned.

### Master wrapping keys
- Exactly one active wrapping key ID for new envelopes.
- Old keys remain decrypt-capable while any registered envelope references them.
- Rewrap is batch-bounded, resumable, idempotent, and verifies the new envelope before committing its replacement.
- Retirement is denied unless the reference count is zero and a full inventory is available.
- Never expose master key bytes or private key bytes in API responses, logs, or audit rows.

### HMAC assertion keys
- One active key signs new assertions; bounded previous keys verify during a configured overlap.
- Strict maximum key-ring size, key IDs, key lengths, assertion lifetime and clock skew.
- Retirement is denied while overlap is active; unknown/expired IDs fail closed.
- Rotation does not invalidate already-issued short-lived assertions inside the approved overlap window.

## Atomic work stages

1. **Contracts and red tests:** lifecycle state machine, operation IDs, error codes, key ring parsing and audit invariants.
2. **Tenant Ed25519 lifecycle:** authenticated begin/complete/retire/revoke operations, idempotent recovery and verification grace.
3. **Master wrapping lifecycle:** inventory, batch rewrap, progress cursor, integrity verification, zero-reference retirement gate.
4. **HMAC lifecycle:** active/verify-only ring contract, bounded overlap, rotation and retirement gates.
5. **Cross-layer adversarial acceptance:** concurrent rotation, duplicate retries, signer RPC loss, stale key response, envelope tamper, missing old key, partial batch failure, HMAC overlap expiry, clock skew and tenant substitution.

## Required tests and evidence

- Every behavior starts with a focused failing test observed for the intended assertion (red), then a passing implementation run (green).
- Cloudflare Vitest exercises production Durable Object and Worker entry points.
- Include deterministic concurrency and failure injection; no tests may read live secrets.
- Run full Node/Vitest suite, syntax checks, npm audit, Wrangler dry-runs and Full History Secret Scan on the exact final head.
- Record exact branch/base/head SHAs and CI run IDs.
- Any migration must be additive, transactional, backward-compatible for reads, and must not invent historical lifecycle metadata.

## Explicit non-goals

No secret creation/rotation in Cloudflare, no live key provisioning, no namespace or binding changes, no Staging/Production deployment, no merges, no PR promotion, no live data migration, and no claims of independent review from owner-authored tests or CI.


## Implementation notes — 2026-12-03

### Stage 1: Tenant Ed25519 lifecycle
- Implemented an authenticated, tenant-scoped `rotateExecutionSigningKey` operation.
- Rotation identity binds the expected active key, new key, rotation ID and explicit `verifyOnlyUntil` timestamp.
- The previous active key becomes `verify_only` and the replacement becomes `active` in one TenantDirectory SQLite transaction.
- Rotation preparation is durable and idempotent. A retry of the same rotation ID reuses the pending operation; conflicting parameters and concurrent rotations fail closed.
- Schema v6 records immutable rotation operations. Schema v7 adds the bounded verification deadline and transition guards.
- The permit verifier accepts `verify_only` public-key metadata only while its `verifyOnlyUntil` timestamp is in the future. The maximum configured grace is 30 days.
- Exact-head CI on implementation snapshot `39858aadeb715ea6b6582c7464c79ad344fa4bf4`: 264 Vitest tests / 31 files passed; npm audit reported 0 vulnerabilities; syntax and Wrangler dry-runs passed. A later HMAC-policy integration introduced a missing second verifier argument; that defect is being repaired and the latest head must be reverified before stage acceptance.

### Stage 3: HMAC assertion overlap
- Added a strict non-secret policy document in `TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY`:
  `{"activeKeyId":"new-key-id","verifyOnlyUntil":{"old-key-id":<unix-ms-deadline>}}`.
- Exactly one key signs new assertions. Previous keys may verify only until their explicit deadline. Every non-active key in the configured key set must have a deadline; unknown, unlisted, expired or retired keys fail closed.
- The policy must be present in both TenantDirectory and Admission Signer environments. The live Cloudflare configuration has not been changed.
- Rotation procedure: provision the new secret out of band; publish a key set containing new + previous key and a policy with the new active ID plus a bounded deadline for the previous ID; after the deadline, remove the previous key from both key set and policy. Never commit key bytes to Git.
- The assertion lifetime remains 30 seconds; operational overlap must account for assertion lifetime and clock skew. The policy is not a substitute for an audited secret-manager change record.

### Stage 2: Master wrapping-key inventory blocker
- Admission Signer is currently stateless for key-envelope inventory, while encrypted envelopes are stored in per-tenant TenantDirectory Durable Objects.
- The Wrangler source declares no global tenant/key inventory registry and Durable Object namespaces do not provide a complete tenant enumeration API. Therefore a per-tenant rewrap success cannot prove that every envelope in the system has been rewrapped.
- **Hard gate:** do not retire an old master wrapping key based only on per-tenant progress or an operator-supplied partial list. A trusted global tenant registry / complete inventory authority must be implemented and backfilled from an authoritative source before global zero-reference retirement can be proven.
- Next master-key work may implement per-tenant bounded rewrap and integrity verification, but the global retirement gate remains closed until inventory completeness is independently evidenced.

### Verification discipline
- The red result for initial Ed25519 rotation was observed on exact head `6b28d813d3df8047ed25958e7cdad16af773c5f3`: the new operation was rejected because the authenticated admin-assertion operation was not yet supported.
- The rotation implementation then passed on exact head `775a629298e77ba040e385d217289aaee812cde0` with 263 Vitest tests.
- The bounded grace implementation passed on exact head `39858aadeb715ea6b6582c7464c79ad344fa4bf4` with 264 Vitest tests.
- HMAC policy changes must be reported separately and are not considered complete until the current exact head has green CI and Full History Secret Scan.


### Additional Stage 1 and Stage 2 implementation — exact source snapshot `d40b35040706665b7748d02a3dd93c085a0a256a`

- Added authenticated `revokeExecutionSigningKey`: only `verify_only` keys may be retired by the normal API; routine revocation requires the grace deadline to have elapsed. Emergency/operator revocation requires an explicit `force` flag and reason code. Active-key revocation is rejected to avoid silently leaving a tenant without a signer.
- Key lifecycle operations require a current server-time assertion (±5 seconds); callers cannot advance the grace clock by supplying a future timestamp.
- Added Admission Signer `POST /internal/v1/rewrap`. It authenticates a distinct `rewrapExecutionKey` HMAC assertion bound to tenant/key/envelope/target digest, decrypts using the envelope's original master key, encrypts under the current active master key, decrypts the new envelope again, and verifies a fresh Ed25519 challenge signature against the unchanged public key. Private key bytes are never returned.
- Added per-tenant `rewrapExecutionSigningKeys` batch API. It uses a stable operation ID, bounded batch size (1–20), durable lexical cursor, per-row transactional envelope/cursor updates, append-only audit events, retry recovery and a per-tenant rewrap lock. New key provisioning and Ed25519 rotation are paused while a tenant rewrap is in progress; existing active-key signing remains available.
- Schema v8 adds an immutable per-tenant rewrap operation registry. The key-envelope update trigger permits envelope mutation only while an authenticated per-tenant rewrap operation is in progress; public-key identity and key lifecycle state remain protected.
- The per-tenant completion result is **not** a global master-key retirement certificate. Global zero-reference proof remains blocked until a complete tenant inventory registry and authoritative legacy backfill exist.

### Exact-head verification — snapshot `d40b35040706665b7748d02a3dd93c085a0a256a`
- Cloud Engineering Connector CI run `47121429467`: **SUCCESS**.
- Vitest: **31 files / 268 tests passed**.
- npm audit: **0 vulnerabilities reported**.
- JavaScript syntax checks and Wrangler dry-runs for default and Staging configurations: **SUCCESS**.
- Post-deploy Staging smoke: **SKIPPED**; no deployment occurred.
- Full History Secret Scan run `47121429533`: **IN PROGRESS** at this record; do not claim final secret-scan completion until it reports success.
- PR #560 remains Draft/Open, based on PR #557's exact head `b32a6f4a0385a75dc323265b1957dd6fb82b4559`; PR #557 and #559 remain Draft/Open and unmerged.
