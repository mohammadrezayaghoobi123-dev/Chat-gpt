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
