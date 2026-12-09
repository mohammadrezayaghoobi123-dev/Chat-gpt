# TenantDirectory Administrative Control Plane

Date: 2026-12-07
Status: Draft implementation contract for PR #611

## Purpose

Expose the existing TenantDirectory membership-revocation and reconciliation
state machine through a narrowly scoped, independently authenticated control
plane. This is an administrative API, not an MCP tool and not an end-user
membership API.

The route does not create a new revocation protocol. It orchestrates the
existing Directory-signed transition, Ledger authorization fence, immutable
Ledger receipt, and Directory finalization.

## Security boundary

The route is available only at `POST /admin/tenant-directory`.

It requires all of the following:

- `TENANT_DIRECTORY_CONTROL_TOKEN`: a dedicated bearer credential, 32–512
  characters. It must not reuse `MCP_AUTH_TOKEN`, a Worker assertion, or a
  Ledger/Executor credential.
- `TENANT_DIRECTORY_CONTROL_TENANTS`: a JSON array of explicitly permitted
  tenant IDs. Wildcards are not supported. An absent, malformed, duplicated,
  or empty scope fails closed.
- `TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS`,
  `TENANT_DIRECTORY_ADMIN_ASSERTION_ACTIVE_KID`, and
  `TENANT_DIRECTORY_ADMIN_ASSERTION_KEY_POLICY`: the HMAC assertion key ring,
  active key identifier, and governed verification-overlap policy used to sign
  the existing `beginMembershipRevocation` operation. The private key material
  remains in Worker secrets and is never returned by the API. During rotation,
  the active key ID must match the policy's `activeKid`; any previous key must
  appear in `verifyOnlyUntil` with a bounded expiry. The route passes the same
  policy into assertion creation that TenantDirectory uses for verification.
- `MCP_RATE_LIMITER`: the existing Cloudflare rate-limit binding, used with
  the separate `tenant-directory-control:` namespace.

The route rejects browser-origin requests, requires JSON, compares the complete
Bearer credential using the existing constant-time comparison helper, and
checks the tenant allowlist before obtaining a Durable Object stub. No request
is forwarded to the MCP endpoint.

## API contract

### Begin or replay a membership revocation

Request:

```http
POST /admin/tenant-directory
Authorization: Bearer <TENANT_DIRECTORY_CONTROL_TOKEN>
Content-Type: application/json
```

```json
{
  "action": "revoke",
  "tenantId": "tenant-example",
  "principalId": "principal-example",
  "expectedVersion": 4,
  "transitionId": "revocation-example-0001"
}
```

The caller supplies a stable transition ID and the exact expected membership
version. The Worker signs a short-lived, target-bound
`beginMembershipRevocation` assertion and asks TenantDirectory to commit the
serialized intent. If the intent is pending, the Worker submits its signed
transition to the tenant's OrchestratorLedger, then asks TenantDirectory to
reconcile from the immutable Ledger receipt.

An exact retry reuses the same transition ID and expected version. The
Directory's immutable intent and Ledger receipt determine whether the
operation is pending or already finalized. A changed target/version is a
conflict, not a new operation.

### Reconcile existing revocation intents

Request:

```json
{
  "action": "reconcile",
  "tenantId": "tenant-example",
  "limit": 20,
  "after": {
    "createdAt": 1800000000000,
    "transitionId": "revocation-example-0001"
  }
}
```

`limit` defaults to 20 and is bounded by the TenantDirectory contract to
1–50. `after` is the exact opaque cursor returned by a prior reconciliation
response. Omit it for the first page.

Each reconciliation result includes the intent's `createdAt` and
`transitionId`. Results are strictly ordered by that keyset tuple. A
`FINALIZED` result has `reason: null`; `PENDING` and `FAILED` results
carry a non-empty reason code. When `hasMore` is true, `nextCursor` must
match both keyset fields of the final result; the Worker rejects summaries
that violate these invariants.

## Response and retry semantics

- `200`: the requested revocation/reconciliation operation completed without
  pending, failed, or additional paginated work.
- `202`: the intent is durable but Ledger projection or Directory
  finalization is pending, failed, unknown, or more pages remain. The caller
  must retry using the same transition ID for `revoke`, or the returned cursor
  for `reconcile`.
- `401`: missing or invalid dedicated control credential.
- `403`: browser-origin request or tenant outside the explicit scope.
- `409`: Directory rejected the revocation request, including stale expected
  membership version or transition-ID conflict.
- `429`: rate limit exceeded.
- `503`: required credential, scope, signer, binding, or rate limiter is not
  configured.
- `502`: Directory reconciliation failed before a durable result could be
  returned.

If the Ledger call times out after the transition is submitted, the API returns
`202` with Ledger state marked unknown. It does not claim that the transition
failed or succeeded. A later `reconcile` request checks the authoritative
Ledger receipt and finalizes only when that receipt exactly matches the
immutable Directory intent.

## Operational setup

Configure the dedicated token and assertion key material as Worker secrets.
Configure the tenant allowlist as a Worker variable or secret containing a
JSON array. Do not commit any credential values or real tenant identifiers.

Before enabling the route in an environment:

1. Verify the Directory and Ledger bindings point to the same environment and
   tenant namespace.
2. Configure a separate high-entropy control token and test rejection of the
   MCP token.
3. Configure the admin assertion key ring and active key ID.
4. Configure the explicit tenant allowlist and verify an out-of-scope tenant is
   rejected before Durable Object access.
5. Exercise a synthetic revocation in non-production and verify the immutable
   Ledger receipt, Directory finalization row, and audit event.
6. Verify retry after a lost response returns the existing transition and
   receipt without incrementing membership version or authorization epoch
   again.

## Explicit limits

- This change does not deploy or configure production secrets.
- The API is tenant-scoped by an explicit allowlist but currently uses one
  dedicated control credential for that allowlist; per-tenant credential
  identities and multi-key overlap are not implemented.
- The route supports externally scheduled reconciliation through the
  `reconcile` action. A native Cloudflare Cron Trigger is not enabled in this
  change because the repository has no authoritative tenant inventory for a
  safe global sweep. A tenant registry or a reviewed explicit schedule scope
  must exist before automatic cron fan-out is added.
- This route does not cancel external work already dispatched to an Executor.
- No cross-Durable-Object ACID transaction is claimed.
- Staging, Production, Main, Merge, and Deploy are outside this PR.
