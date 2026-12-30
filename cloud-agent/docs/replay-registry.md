# Replay Registry — candidate backend contract

## Status and release boundary

This implementation adds a dedicated SQLite-backed Durable Object and an authenticated Worker endpoint. It remains a **feature-branch candidate**. An isolated Staging Worker is deployed; Production has not been deployed or changed. The Worker-side authentication secret is absent, and no authenticated live end-to-end consumption has been demonstrated.

### Isolated Staging deployment evidence — refreshed 2026-12-24

- Worker: `master-brain-cloud-agent-replay-staging`
- Endpoint: `https://master-brain-cloud-agent-replay-staging.mohammadrezayaghoobi123.workers.dev/internal/replay-registry/consume`
- Active deployment: `69106c40-5497-4408-8171-63f0fb512a67`
- Active version: `24c0cda9-3b28-46a7-8466-ccd7926c9b03` (100% of Staging traffic)
- Durable Object binding: `REPLAY_REGISTRY` → `ReplayRegistry`; namespace
  `05beeb56b0694524b93b9827c1d8e61a`; Staging migration tag `v1`.
- On 2026-12-24, the active Worker module bytes were read directly from
  Cloudflare and compared byte-for-byte with PR #755 source commit
  `2548daf3adacb4a3954c12e57fea2e2bf72dd26b`:
  - `src/core.js`: `1705374d055c061eca58509ad3021e2f692005b5`
  - `src/replay-registry.js`: `5d5c4db5dda8508e242edc3e84dd30db054a2da6`
  - `src/replay-registry-staging.js`: `0299e9eb2d90190b77fe5fac640fe6fa6085ebea`
  All three module contents matched exactly. The deployment metadata identifies
  its upload source as API, so this byte-level comparison—not a Cloudflare
  commit annotation—is the source-identity evidence.
- The Cloudflare Worker secret inventory is empty. No
  `REPLAY_REGISTRY_AUTH_TOKEN` binding is configured. The deployed handler
  returns HTTP 503 when this configuration is missing, before parsing the
  request or accessing the Durable Object.
- The namespace binding is present, but live Durable Object instance
  initialization/migration execution has not been proven: no authenticated
  request has reached the object. No authenticated POST or state-changing
  consume test was attempted.
- This Staging deployment is separate from the Production Worker
  configuration. Production has not been deployed or changed.

The Security Engine consumer integration exists separately in Draft PR #38.
Its CI verifies the consumer and workflow contract, but the live authenticated
call remains unverified. The workflow pins the Staging endpoint and references
`secrets.REPLAY_REGISTRY_AUTH_TOKEN`; the GitHub secret value/availability is
not readable through the current connection.

The Security Engine evidence record MUST remain `anti_replay_status=NOT_IMPLEMENTED`
until the complete consumer path and production recovery properties are
independently verified. Passing local `workerd` tests or deploying the Staging
Worker does not establish production enforcement.

## Trust boundary

The only accepted identity is pinned to:

- OIDC issuer: `https://token.actions.githubusercontent.com`
- Workflow identity: `https://github.com/mohammadrezayaghoobi123-dev/master-brain-security-engine/.github/workflows/trusted-candidate-source-fetch.yml@refs/heads/main`
- Repository ID: `1490047517`

The caller must validate the Sigstore bundle, OIDC issuer, exact workflow identity, repository ID, run binding, evidence schema, and record digest **before** calling this endpoint. The registry does not verify Sigstore itself. The shared bearer secret is a transport authorization credential, not proof of OIDC identity. Its use must be restricted to the already-verified workflow step.

## Worker API

`POST /internal/replay-registry/consume`

Required headers:

- `Authorization: Bearer <REPLAY_REGISTRY_AUTH_TOKEN>`
- `Content-Type: application/json` (media type is checked case-insensitively; an optional parameter such as `charset=utf-8` is accepted)

Requests without the JSON media type are rejected with HTTP 415 after bearer authentication and before the request body is parsed or the Durable Object is contacted.

Required JSON keys (additional keys are rejected):

| Field | Type / constraint |
|---|---|
| `issuer` | exact pinned OIDC issuer |
| `workflow_identity` | exact pinned workflow identity including `@refs/heads/main` |
| `repository_id` | integer `1490047517` |
| `run_id` | positive safe integer |
| `run_attempt` | positive safe integer |
| `record_sha256` | 64 lowercase hexadecimal characters |

Request body is limited to 4 KiB. The token must be configured as a Worker secret with 32–512 characters. Missing/invalid server configuration and unavailable storage fail closed with HTTP 503; invalid credentials return 401; malformed or untrusted identity returns 400.

## Atomicity and partitioning

A canonical JSON tuple containing the version label `replay-registry-v1` and the complete five-part workflow identity is SHA-256 hashed into one of 32 fixed Durable Object shards. All calls for the same identity therefore reach the same shard, while the database primary key remains the complete identity tuple. This avoids creating one Durable Object per workflow run. The object independently validates the payload and uses SQLite-backed Durable Object storage. The shard count and namespace are versioned; changing either requires an explicit migration strategy that preserves historical uniqueness, or old identities could route to an empty shard.

Inside one synchronous storage transaction:

1. Read the consumption row by the full identity tuple.
2. If absent, insert the digest and first-consumption timestamp and classify the request as `CONSUMED`.
3. If present with the same digest, classify the request as `REPLAY`.
4. If present with a different digest, classify the request as `IDENTITY_CONFLICT`.
5. Insert or atomically update one `replay_audit_summary` row for the identity using a SQLite upsert.

The consumption row and its audit summary share the same full-identity composite primary key. The summary stores the immutable first-consumption timestamp, replay and conflict counters, first/last timestamps for each outcome, and the last outcome/time. Repeated attempts update counters in place; they do not append unbounded event rows. The SQL upsert performs counter increments inside the same transaction, avoiding application-side read/modify/write lost updates. If any write fails, consumption and summary changes roll back together.

### Legacy audit migration

On Durable Object initialization, schema creation and legacy migration execute in one synchronous storage transaction. If `replay_audit_events` exists, migration:

- Rejects orphan events without a consumption row.
- Requires exactly one `CONSUMED` event per consumed identity and no consumption without its corresponding event.
- Verifies `CONSUMED` and `REPLAY` digests match the consumption digest, while `IDENTITY_CONFLICT` digests differ.
- Aggregates counters and first/last event timestamps in event-ID order.
- Reconciles the number of migrated summary rows with the number of legacy identities.
- Drops `replay_audit_events` only after all checks pass, within the same transaction.

Any inconsistency or SQL failure aborts the transaction. The old table remains intact and the Durable Object fails closed rather than silently discarding or guessing at historical data.

The summary is bounded per identity, not globally bounded: new unique identities still consume storage, and no automatic TTL or deletion is applied to `replay_consumptions`. The summary is operational audit metadata, not an independently tamper-evident log; it does not prevent privileged modification, database deletion, or whole-database rollback.

## Outcomes

| Result | HTTP | Meaning |
|---|---:|---|
| `CONSUMED` | 201 | First successful consumption |
| `REPLAY` | 409 | Exact identity and digest already consumed |
| `IDENTITY_CONFLICT` | 409 | Identity already bound to another digest |
| Unsupported media type | 415 | Request body is not declared as JSON; no consumption is attempted |
| Unavailable / transaction failure | 503 | Fail closed; caller MUST NOT continue |

A retry is not idempotent success. The authenticated `POST /internal/replay-registry/receipt` endpoint performs a read-only lookup using the same full identity tuple and exact digest. It returns `200 CONSUMED` with the original `consumed_at` only for an exact match; unknown identities and digest mismatches both return `404 NOT_FOUND` to avoid distinguishing those cases. The lookup does not increment replay/conflict counters or mutate consumption state. It is an authenticated database lookup, not a cryptographically signed receipt and not proof against privileged storage rollback.

## Configuration and integration still required

- **Production remains undeployed:** bind `REPLAY_REGISTRY` and apply migration `v3` only through a separately authorized Production deployment. The isolated Staging Worker uses its own `wrangler.staging.toml`, namespace, and migration tag `v1`; do not treat it as the Production namespace.
- Provision the high-entropy `REPLAY_REGISTRY_AUTH_TOKEN` independently as a Cloudflare Worker secret and a GitHub Actions secret. Staging secret availability has not been verified. Do not place secret values in source, repository variables, logs, or command-line arguments.
- Draft Security Engine PR #38 pins the isolated Staging endpoint in its post-verification consume step. A Production `REPLAY_REGISTRY_URL` variable must be configured separately, only after a Production endpoint is deployed and verified.
- PR #38 contains the consumer workflow change, strictly after Sigstore and identity verification, with the secret scoped to that step. The PR remains Draft/unmerged and no authenticated live POST has been verified.
- Integrate the authenticated read-only receipt-recovery endpoint into the Security Engine consumer only after the Worker contract passes exact-head validation; it must not convert a second consume into success.
- Define and test backup, retention, recovery, anti-rollback, key custody, and monitoring. Durable Object persistence and a transaction do not alone prove resistance to administrative rollback or deletion.
- Run a live Staging concurrency/replay/conflict/failure matrix, then a separate Production matrix after authorized deployment, before changing any evidence status.

## Local verification

The runtime test suite uses the Cloudflare Workers Vitest plugin and local SQLite-backed Durable Objects. It covers first consume, exact replay, authenticated receipt recovery after a committed response loss, unknown-identity and digest-mismatch concealment, read-only audit-counter preservation, distinct run attempts, concurrent consumers, 1,000 replay plus 1,000 conflict attempts compacted into one summary row, valid legacy migration, fail-closed migration on orphan data, forged identities, authentication failure, missing binding, and atomic consumption/summary updates. These tests are necessary but do not establish live Cloudflare durability, independent audit integrity, anti-rollback, or Production readiness.


## Authenticated receipt recovery

`POST /internal/replay-registry/receipt` accepts the same bounded JSON identity-and-digest payload and the same bearer authentication and JSON media-type requirements as the consume endpoint. It performs a read-only lookup in the same Durable Object shard. An exact identity and digest match returns the immutable first-consumption timestamp; an absent identity or digest mismatch returns the same 404 response. Storage/binding failures return 503. The endpoint does not convert a replay attempt into a new consumption or modify audit counters.

Callers may use this endpoint only after an ambiguous transport outcome. A receipt lookup result is actionable only when the authenticated response is HTTP 200, has status `CONSUMED`, and returns a non-empty original `consumed_at`. Any other result remains unconfirmed and must fail closed. This endpoint is not a signed receipt and does not solve privileged database rollback, deletion, or cross-account key compromise.
