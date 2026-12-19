# Replay Registry — candidate backend contract

## Status and release boundary

This implementation adds a dedicated SQLite-backed Durable Object and an authenticated Worker endpoint. It is a **feature-branch candidate only**. No Cloudflare deployment, namespace materialization, production secret provisioning, Security Engine workflow change, or live end-to-end consumption has occurred.

The Security Engine evidence record MUST remain `anti_replay_status=NOT_IMPLEMENTED` until the complete consumer path and production recovery properties are independently verified. Passing local `workerd` tests is not production enforcement.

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
- `Content-Type: application/json`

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
2. If absent, insert the digest and first-consumption timestamp.
3. If present with the same digest, return `REPLAY`.
4. If present with a different digest, return `IDENTITY_CONFLICT`.
5. Append the corresponding audit event.

The consumption row has a database-enforced composite primary key. Audit insertion and first consumption are in the same transaction; an exception rolls both back. The audit table is append-only by this implementation's behavior, not cryptographically tamper-evident against privileged storage modification or whole-database rollback.

## Outcomes

| Result | HTTP | Meaning |
|---|---:|---|
| `CONSUMED` | 201 | First successful consumption |
| `REPLAY` | 409 | Exact identity and digest already consumed |
| `IDENTITY_CONFLICT` | 409 | Identity already bound to another digest |
| Unavailable / transaction failure | 503 | Fail closed; caller MUST NOT continue |

A retry is not idempotent success. There is no receipt-recovery read endpoint in this change, and the returned timestamps are not a cryptographically signed receipt.

## Configuration and integration still required

- Bind `REPLAY_REGISTRY` and apply migration `v3` by a separately authorized deployment.
- Provision the same high-entropy `REPLAY_REGISTRY_AUTH_TOKEN` independently as a Cloudflare Worker secret and a GitHub Actions secret. Do not place it in source, a repository variable, logs, or command-line arguments.
- Add a non-secret `REPLAY_REGISTRY_URL` GitHub Actions variable only after the endpoint is deployed and verified.
- Update the trusted Security Engine workflow on a separate feature branch/PR, placing the registry call strictly after Sigstore and identity verification and scoping the secret to that step only.
- Add an independently authenticated receipt-recovery path if callers require recovery after ambiguous network timeouts; it must not convert a second consume into success.
- Define and test backup, retention, recovery, anti-rollback, key custody, and monitoring. Durable Object persistence and a transaction do not alone prove resistance to administrative rollback or deletion.
- Run a live concurrency/replay/conflict/failure matrix against the deployed backend before changing any evidence status.

## Local verification

The runtime test suite uses the Cloudflare Workers Vitest plugin and local SQLite-backed Durable Objects. It covers first consume, exact replay, digest conflict, distinct run attempts, concurrent consumers, forged identities, authentication failure, missing binding, and atomic audit insertion. These tests are necessary but do not establish live Cloudflare durability, independent audit integrity, or Production readiness.
