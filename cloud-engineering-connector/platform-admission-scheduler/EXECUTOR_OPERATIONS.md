# Tenant-Scoped OpenClaw Executor Operations

## Scope and trust boundaries

The Scheduler Worker is the narrow server-to-server gateway between an OpenClaw Executor and OrchestratorLedger.

- One credential maps to exactly one `executorId`, `tenantId`, and `projectId`.
- OpenClaw never supplies these identity fields in request bodies.
- The Worker derives them from `PLATFORM_EXECUTOR_CLIENTS` and mints short-lived Ledger worker assertions internally.
- The Ledger remains authoritative for Task admission, Start Reservation, Lease generation, assertion JTI consumption, state transitions, and fencing.
- The Executor can move a Task from `SCHEDULED` to `RUNNING`, then to `VERIFYING` or `BLOCKED`. It cannot complete or self-approve a Task.
- A successful `VERIFYING` transition intentionally retains the Lease row until expiry. Releasing it would allow the Ledger claim-candidate synchronizer to re-admit a `VERIFYING` Task before independent review. After expiry, the existing Ledger reconciliation gate prevents automatic reclaim without explicit evidence.

## Credential generation

Generate a credential on an operator-controlled machine:

```bash
node scripts/generate-executor-token.mjs
```

The command prints two values:
- A random 256-bit bearer token. Put it only in the dedicated OpenClaw Gateway environment variable named by `tokenEnv`.
- Its SHA-256 digest. Put only the digest in the Cloudflare `PLATFORM_EXECUTOR_CLIENTS` secret.

The script does not write files. Do not commit the output, store the bearer in repository configuration, include it in task evidence, or send it through chat.

## Credential registry

Configure the Cloudflare Worker secret `PLATFORM_EXECUTOR_CLIENTS` as a JSON array:

```json
[
  {
    "keyId": "executor-key-01",
    "tokenSha256": "REPLACE_WITH_64_CHARACTER_SHA256_HEX",
    "executorId": "openclaw-executor-01",
    "tenantId": "tenant-01",
    "projectId": "project-01",
    "status": "active"
  }
]
```

Statuses:
- `active`: may claim, start, renew, and verify.
- `verify_only`: may renew and settle an already-started execution; cannot claim or start new work.
- `revoked`: rejected for all operations.

For rotation, add a new key record with a new `keyId` and digest, update the OpenClaw environment to the new bearer, then mark the previous key `verify_only` while outstanding work settles. Revoke the old key after the transition window. No automatic key provisioning or rotation endpoint exists.

## OpenClaw configuration

The plugin configuration binds one Gateway instance to one Tenant and one Project:

- `endpoint`: HTTPS URL of the Scheduler Worker.
- `executorId`, `tenantId`, `projectId`: exact values registered in the Worker secret.
- `tokenEnv`: environment variable name holding the raw bearer token; never the token value itself.
- `agentId`: the configured OpenClaw Agent.
- `pollIntervalMs`: bounded polling cadence.
- `heartbeatIntervalMs`: bounded Lease renewal cadence.
- `maxTaskDurationMs`: upper bound after which uncertain work is quarantined.

The Gateway's default Agent workspace and state directory must be dedicated to this one Tenant/Project. For another Tenant or Project, use a separate Gateway instance, state directory, workspace, and credential. Multi-tenant execution inside one Gateway process is not supported by v1.

## HTTP routes

All routes are HTTPS, POST-only, JSON-only, no-store, and reject browser Origin headers:

- `/executor/v1/claim`
- `/executor/v1/renew`
- `/executor/v1/start`
- `/executor/v1/verify`

The API accepts no client-supplied tenant/project/executor identity. It does not expose worker assertions or Ledger key material.

## Rate limiting and exposure gate

The current Worker implementation does not provide a durable per-key rate limiter. Before any external exposure:
- Configure Cloudflare edge rate limiting for the `/executor/v1/*` path.
- Set limits per source and credential where the platform supports it.
- Test burst, replay, and denial behavior in Staging.
- Verify that rate limiting cannot cause a committed claim to be mistaken for a failed claim; claim retries must reuse the same `claimOperationId`.

No rate-limiting rule, secret, Worker binding, Durable Object namespace, or deployment is created by this source change.

## Failure and recovery

- Claim transport uncertainty: retry only with the same persisted `claimOperationId`.
- Start transport uncertainty: retry the exact claim operation and idempotent start request.
- Lease renewal uncertainty: stop admitting new work and preserve the active Task as `UNKNOWN`.
- Run timeout, host shutdown, or uncertain run completion: preserve `UNKNOWN`; do not auto-run again.
- Successful execution: move to `VERIFYING`; retain the Lease until expiry and hand evidence to an independent reviewer.
- Failed execution: move to `BLOCKED`; do not auto-retry.
- `COMPLETED` requires the existing independent reviewer/owner flow.

## Deployment prerequisites

Not performed here:
- Create the Cloudflare `PLATFORM_EXECUTOR_CLIENTS` secret.
- Provision the OpenClaw environment token.
- Verify existing `ORCHESTRATOR_LEDGER` and `LEDGER_WORKER_ASSERTION_KEYS` bindings in Staging.
- Configure edge rate limiting.
- Install or enable the OpenClaw plugin.
- Deploy any Worker or modify Production.
