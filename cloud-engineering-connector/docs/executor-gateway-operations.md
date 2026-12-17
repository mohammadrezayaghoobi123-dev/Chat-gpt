# Executor Gateway Operations

This runbook describes the Cloudflare Worker secrets required by the authenticated
Platform Executor Gateway. It does not provision secrets, change Cloudflare resources,
or authorize a deployment.

## Runtime contract

The gateway reads these bindings/secrets:

| Name | Type | Purpose |
| --- | --- | --- |
| `EXECUTOR_CREDENTIALS` | Secret containing canonical JSON | Maps credential key IDs to worker IDs, credential SHA-256 digests, and lifecycle status |
| `LEDGER_WORKER_ASSERTION_KEYS` | Secret containing JSON | HMAC key set used to mint short-lived, tenant/project/task-scoped Ledger assertions |
| `LEDGER_WORKER_ASSERTION_ACTIVE_KID` | Secret string | Key ID selected for newly minted assertions |
| `ORCHESTRATOR_LEDGER` | Durable Object binding | Tenant-sharded Ledger; the object name is the validated `tenantId` |
| `MCP_RATE_LIMITER` | Rate-limit binding | Per-worker gateway request limiting |

The two Durable Object/rate-limit bindings are declared in `wrangler.toml`.
The three secret values are intentionally absent from that file and must never be
placed in `[vars]`, committed to Git, or included in logs.

The gateway fails closed when any required secret or binding is missing or malformed.
A missing credential map or assertion-key configuration returns a dependency/configuration
failure; it does not fall back to request-supplied worker identity.

## Secret formats

### Executor credentials

`EXECUTOR_CREDENTIALS` must be canonical compact JSON, with keys sorted
lexicographically at every object level. Each entry has exactly these fields:

- `workerId`: bounded worker identifier.
- `credentialSha256`: lowercase SHA-256 hex digest of the opaque bearer token only.
- `status`: `active`, `drain_only`, or `revoked`.

The client sends the credential as:

```text
Authorization: Bearer oec1.<key-id>.<base64url-token>
```

Generate a token from 32 cryptographically random bytes (43 base64url characters).
Store the raw token only in the executor's secret store. Store only its SHA-256 digest
in `EXECUTOR_CREDENTIALS`. Do not reuse the HMAC assertion key as an executor token.

The credential map is limited to 8 KiB and 32 entries. A `drain_only` credential
cannot claim new work but remains usable for lease/state/transition operations so
existing work can be drained. A `revoked` credential is rejected.

### Ledger worker assertion keys

`LEDGER_WORKER_ASSERTION_KEYS` is a compact JSON object mapping key IDs to either
64–128 lowercase hex characters (32–64 random bytes) or canonical base64url encoding
of 32–64 random bytes. The implementation currently accepts at most two keys.
`LEDGER_WORKER_ASSERTION_ACTIVE_KID` must name one key in that object.

Assertions are HMAC-SHA256 signed, short-lived (60 seconds), and bound to the
worker, operation, tenant, project, and task (except the explicitly permitted
candidate-claim scope). Never send the key set to an executor.

## Generate values locally

Use a trusted local Node.js environment. The following script generates fresh
independent material and prints values for secure transfer to the secret manager.
Run it in a private terminal; do not paste its output into chat, tickets, shell
history, source control, or CI logs.

```js
node --input-type=module <<'NODE'
import { randomBytes, createHash } from "node:crypto";

const kid = "executor-20261218";
const workerId = "executor-primary";
const token = randomBytes(32).toString("base64url");
const credentialMap = {
  [kid]: {
    workerId,
    status: "active",
    credentialSha256: createHash("sha256").update(token, "utf8").digest("hex"),
  },
};
const assertionKid = "ledger-20261218";
const assertionKey = randomBytes(32).toString("hex");

const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
};

console.log("EXECUTOR_AUTHORIZATION=Bearer oec1." + kid + "." + token);
console.log("EXECUTOR_CREDENTIALS=" + JSON.stringify(canonical(credentialMap)));
console.log("LEDGER_WORKER_ASSERTION_KEYS=" + JSON.stringify({ [assertionKid]: assertionKey }));
console.log("LEDGER_WORKER_ASSERTION_ACTIVE_KID=" + assertionKid);
NODE
```

The example identifiers are illustrative only. Select a unique key ID and the intended
server-side worker ID for each executor. The credential token and assertion key are
independent secrets.

## Provisioning

Provision each value as a Cloudflare Worker secret for the intended environment.
Wrangler prompts for the value; paste it from a secure secret manager rather than
putting it in the command line.

Production/default environment:

```sh
npx wrangler secret put EXECUTOR_CREDENTIALS
npx wrangler secret put LEDGER_WORKER_ASSERTION_KEYS
npx wrangler secret put LEDGER_WORKER_ASSERTION_ACTIVE_KID
```

Staging environment:

```sh
npx wrangler secret put EXECUTOR_CREDENTIALS --env staging
npx wrangler secret put LEDGER_WORKER_ASSERTION_KEYS --env staging
npx wrangler secret put LEDGER_WORKER_ASSERTION_ACTIVE_KID --env staging
```

Use separate credentials and HMAC keys for staging and production. Do not copy
production secrets into staging. Provisioning secrets may trigger a Worker deployment;
perform it only under the repository's separately approved release procedure.
This PR does not authorize or perform that action.

## Rotation procedure

### Executor credential rotation

1. Generate a new independent token and key ID.
2. Add its digest entry with status `active` to the canonical credential map.
3. Change the old credential entry to `drain_only`; update the secret.
4. Move executor clients to the new bearer credential and confirm new claims succeed.
5. Confirm work leased under the old worker identity has drained or been safely released.
6. Mark the old entry `revoked` and update the secret again.

Do not remove the old entry while work still depends on it. If compromise is suspected,
revoke immediately and handle outstanding leases through the incident procedure.

### HMAC assertion-key rotation

1. Generate a new independent key and key ID.
2. Add the new key while retaining the prior key; the implementation permits at most
   two keys.
3. Set `LEDGER_WORKER_ASSERTION_ACTIVE_KID` to the new key ID and update both secrets.
4. Verify new assertions are minted and accepted.
5. Remove the old key from the key set after the maximum assertion lifetime and clock
   skew window have elapsed, then update the key-set secret.

Never remove the active key. Never reuse an executor bearer token as an HMAC key.

## Operational checks and limitations

- Verify the secrets exist in the correct Cloudflare environment without printing
  their values. Secret presence and live authentication are not proven by a successful
  GitHub CI run.
- Verify that the Worker environment has `ORCHESTRATOR_LEDGER` and
  `MCP_RATE_LIMITER` bindings. Missing bindings must remain fail-closed.
- Rate limiting uses two fail-closed buckets: an aggregate `executor:<workerId>`
  ceiling before body parsing, followed by `executor:<workerId>:tenant:<tenantId>`
  after bounded JSON parsing and tenant-ID validation. This preserves a global abuse
  ceiling while preventing one tenant from consuming another tenant's per-tenant
  allowance under a shared executor identity. The aggregate worker ceiling remains
  shared by design; a noisy tenant can still exhaust that aggregate cap, so production
  thresholds must be sized and monitored accordingly.
- `VERIFYING` remains deliberately unavailable. A caller-supplied `resultDigest`
  is not an authoritative artifact verification receipt.
- CI success validates repository tests and static configuration only. It does not
  establish that Cloudflare secrets are provisioned, the deployed Worker is current,
  Durable Object migrations are live, or an end-to-end executor session works.

## Deployed-topology preflight evidence

A read-only Cloudflare architecture inspection on 2026-12-17 found that the
currently deployed Workers do not yet match the source configuration in this
branch:

- The deployed `chat-gpt111` Worker did not expose the
  `ORCHESTRATOR_LEDGER` Durable Object binding.
- The deployed `chat-gpt111-staging` Worker exposed `WRITE_CONTROL` and
  `MCP_RATE_LIMITER`, but did not expose the Ledger, Tenant Directory, or
  Tenant Registry bindings required by this source configuration.
- The deployed `master-brain-cloud-agent` was a separate Worker with no
  observed service binding into this Gateway/Ledger chain.

The branch's `wrangler.toml` declares these bindings for its environments;
that declaration is desired source configuration, not evidence that the
deployed versions already contain them. Treat this mismatch as a hard
deployment-readiness blocker. Before any future deployment, reconcile the
intended Worker/service graph, Durable Object class exports and migrations,
environment-specific bindings, secret provisioning, and rollback plan.
Do not infer that a deployment is safe merely because Wrangler configuration
validation passes.

This inspection was configuration-only. It did not inspect request traffic,
prove exclusive reachability, provision secrets, alter bindings, or deploy
anything. Re-run the read-only topology inspection immediately before any
separately authorized deployment decision.

## Rollback

If a secret update breaks authentication, restore the last known-good secret values
from the approved secret manager. If a key is suspected compromised, do not restore
it; revoke it and rotate. Do not roll back by weakening validation, accepting
body-supplied worker IDs, switching to a global Ledger object, or enabling
`VERIFYING` without an authoritative verifier.
