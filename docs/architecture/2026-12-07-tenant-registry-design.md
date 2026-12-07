# Tenant Registry and Bounded Reconciliation Scheduling

Date: 2026-12-07
Status: Proposed design gate; documentation only; not an implementation or deployment authorization.

## 1. Purpose and current-state boundary

PR #611 exposes tenant-scoped revocation and reconciliation operations behind a dedicated control credential and an explicit `TENANT_DIRECTORY_CONTROL_TENANTS` allowlist. That variable is a bounded authorization scope, not an authoritative tenant inventory:

- it has no enrollment, suspension, retirement, or tombstone lifecycle;
- it has no revisioned inventory snapshot or append-only ownership audit;
- it cannot distinguish a tenant that is administratively in scope from one that is currently eligible for scheduled reconciliation;
- it does not provide safe, stable pagination for a global scheduler.

The current route therefore remains manually/external-scheduler invoked. This document defines a candidate registry contract only. It adds no runtime behavior, bindings, secrets, Cron Trigger, or tenant identifiers.

## 2. Normative design principles

1. **One authority:** one registry is the source of truth for inventory and scheduling eligibility. Environment variables, deployment manifests, logs, and discovered Durable Object instances are not alternate inventory authorities.
2. **No discovery by enumeration:** do not infer tenants by probing, guessing, or enumerating Durable Object IDs. A tenant enters inventory only through an authenticated enrollment transition.
3. **Fail closed:** registry read/write failure, malformed pages, stale revisions, ambiguous lifecycle state, or uncertain eligibility must result in no dispatch.
4. **No identity reuse:** a tenant identifier is immutable. Retirement creates a permanent tombstone; it does not delete or make the identifier reusable.
5. **Separate lifecycle from membership:** registry suspension/retirement controls administrative scheduling and provisioning; it must not silently mutate TenantDirectory membership or imply that a membership revocation completed.
6. **Bounded work:** every page, sweep, tenant operation, retry, and concurrency level has a hard upper bound.
7. **Evidence over status labels:** a scheduler records a tenant operation as complete only after a validated reconciliation response. Timeout or missing receipt is `unknown/pending`, never success.
8. **No cross-DO transaction claim:** registry, TenantDirectory, and OrchestratorLedger remain independent Durable Object transaction domains.

## 3. Proposed v1 authority and storage model

### 3.1 Registry authority

Use a dedicated TenantRegistry control-plane Durable Object as the sole authoritative catalog for the initial bounded deployment. All registry mutations are serialized by that authority. The initial capacity limit is **500 tenant records**, matching the existing control-plane allowlist's current maximum as a conservative upper bound, not as a claim about expected scale.

At capacity, enrollment fails closed with an explicit capacity error. Do not silently drop records, truncate inventory, or automatically shard. A sharding design and migration proof are required before increasing the cap.

The registry must not share a storage namespace or signing purpose with TenantDirectory or OrchestratorLedger. Its binding and migrations must be environment-isolated (Production vs Staging), like the existing stateful components.

### 3.2 Current-state record

The current-state table is a materialized view; the append-only event table is the audit authority.

Required current-state fields:

- `tenant_id`: immutable primary key and exact TenantDirectory/Ledger namespace key;
- `lifecycle_state`: `pending`, `active`, `suspended`, `retiring`, or `retired`;
- `reconciliation_enabled`: explicit boolean, default false;
- `registry_revision`: monotonically increasing positive integer;
- `created_at`, `updated_at`: validated integer timestamps;
- `last_change_id`: unique idempotency identifier;
- `provisioning_evidence_digest`: digest of non-secret evidence that required environment bindings and tenant namespace were verified;
- `policy_version`: identifier for the registry policy used by the transition.

Required append-only event fields:

- `event_id` and unique `change_id`;
- `tenant_id`, `from_state`, `to_state`, and `registry_revision`;
- `actor_id`, `reason_code`, and bounded non-secret evidence digest;
- `created_at` and `policy_version`.

Never store bearer tokens, private keys, signed credentials, raw personal data, or secret configuration in registry rows or audit events. Enforce append-only event integrity with database constraints/triggers and test attempted update, delete, and replacement.

## 4. Lifecycle state machine

Allowed transitions:

- `pending -> active`: only after explicit enrollment approval and verified environment/namespace evidence; scheduling remains disabled unless separately enabled.
- `active -> suspended`: immediately prevents new scheduler dispatch; does not revoke tenant memberships.
- `suspended -> active`: requires a fresh authorized transition and current provisioning evidence.
- `active -> retiring` or `suspended -> retiring`: blocks new work and begins an explicit retirement checklist.
- `retiring -> retired`: only when no registry-owned scheduled operation is pending/unknown and the retirement evidence is complete.
- `retired` is terminal. No reactivation or identifier reuse in v1.

Invalid transitions, stale expected revisions, duplicate change IDs with different payloads, and attempts to mutate immutable identity must fail with conflict and no partial write.

Scheduling eligibility is exactly:

`lifecycle_state == active && reconciliation_enabled == true`

It is not inferred from tenant membership status, the existence of a Durable Object, or inclusion in the legacy environment allowlist.

## 5. Mutation authorization

Registry enrollment, state transitions, and scheduling enablement are privileged control-plane operations. They must use a dedicated, operation-bound signed operator assertion with:

- issuer, audience, operation, actor, tenant ID, expected registry revision;
- unique assertion ID, issue/expiry times, key ID and policy version;
- a canonical digest of the complete allowlisted request;
- explicit key purpose and governed overlap/retirement policy.

Do not reuse `MCP_AUTH_TOKEN`, `TENANT_DIRECTORY_CONTROL_TOKEN`, TenantDirectory admin assertions, worker assertions, or Ledger transition keys as registry mutation authority. The existing shared control token is not sufficient proof of individual operator identity or tenant enrollment authority.

Read-only page enumeration may use a separate service identity, but must be authenticated and rate limited. Scheduler identity must not have enrollment, suspension, or retirement permissions.

## 6. Stable enumeration and scheduler contract

### 6.1 Snapshot pagination

The registry returns pages from a stable snapshot identified by `snapshot_revision`. The opaque cursor binds:

- snapshot revision;
- last ordered tenant ID;
- page size and filter version;
- integrity/authentication tag.

Ordering is deterministic by tenant ID. A cursor from another snapshot, tenant scope, page size, or filter version is rejected. Cursor parsing and authentication occur before any storage scan.

A snapshot is a bounded view, not an authorization lease. Immediately before each dispatch, the scheduler must re-read the current registry record and confirm it is still active, enabled, and at the expected identity/revision. A tenant suspended after page creation must not receive work from a stale page.

### 6.2 Initial hard limits (proposed)

- maximum catalog entries: 500;
- page size: 20 by default, hard maximum 50;
- concurrent tenant reconciliation calls: 5;
- maximum tenants dispatched by one scheduled run: 50;
- maximum in-flight reconciliation pages per tenant: 1;
- reconciliation page limit passed to TenantDirectory: no more than 50.

These are safety ceilings, not performance claims. Load tests and operational evidence are required before changing them.

### 6.3 Idempotency and progress

A scheduled operation uses a deterministic idempotency key derived from the registry revision, tenant ID, and scheduled window. A retry in the same window must not create a second logical operation.

Persist per-tenant run state with explicit values such as `queued`, `running`, `completed`, `retryable_failure`, and `unknown`. Completion requires a validated response with no pending, failed, or additional pages. A response indicating `hasMore` advances only with its validated opaque cursor. A timeout, malformed response, 202, or unavailable dependency remains pending/unknown.

A failed tenant must not block later tenants in the same bounded batch, but repeated failure must enter bounded backoff and an operator-visible dead-letter state. No infinite retry loop.

### 6.4 Stop and pause semantics

A scheduler run must check a global pause flag and current tenant eligibility before every dispatch. Pausing prevents new calls but does not claim to cancel already-dispatched work. The scheduler records in-flight operations as unknown until their outcome is reconciled. Resume requires a new run/window and must not replay completed idempotency keys.

## 7. Migration from the current environment allowlist

Do not immediately replace or reinterpret `TENANT_DIRECTORY_CONTROL_TENANTS`.

Migration must be staged:

1. Inventory the actual configured Staging tenant scope without exposing secret values.
2. Obtain explicit owner approval for each synthetic/non-production tenant enrollment.
3. Import only validated tenant IDs into the registry using a one-time, idempotent migration manifest with a digest and reviewable evidence.
4. Compare registry inventory against the approved manifest in both directions; any extra or missing tenant blocks cutover.
5. Keep the existing allowlist as a separate break-glass route scope until an independently reviewed authorization design replaces it.
6. Do not let a registry entry expand the current control route's allowlist implicitly.
7. Remove the static allowlist only in a later, separately reviewed change after rollback and recovery are proven.

No real tenant IDs or credentials belong in source control.

## 8. Hostile review: failure modes and required controls

| Threat / failure | Required invariant |
|---|---|
| Stale page after tenant suspension | Re-read current eligibility immediately before dispatch |
| Forged or replayed enrollment | Operation-bound signed assertion, unique change ID, expected revision |
| Tenant ID substitution | Bind tenant ID and namespace key into canonical request digest |
| Retired ID reuse | Permanent tombstone and immutable primary key |
| Registry outage or corruption | No new fan-out; preserve last audit evidence; alert operator |
| Cursor tampering or cross-snapshot replay | Authenticated opaque cursor bound to snapshot/filter/page size |
| Duplicate Cron delivery | Deterministic per-tenant/window idempotency key |
| Scheduler crash after remote success | Reconcile operation receipt before retry; unknown is not success |
| TenantDirectory/Ledger mismatch | Verify environment bindings and exact tenant namespace before enrollment |
| Runaway fan-out | Hard page, concurrency, per-run and retry ceilings |
| Registry/allowlist drift | Explicit bidirectional migration comparison; no implicit scope expansion |
| Malicious or mistaken retirement | Two-step retirement evidence; no deletion; no automatic membership revocation |
| Audit record rewrite | Append-only constraints and hostile mutation tests |
| Clock skew / stale scheduling window | Bounded clock policy; deterministic window; no expiry inferred from local wall clock alone |

## 9. Required RED-before-implementation test matrix

1. Enrollment without assertion, with wrong audience, wrong operation, expired assertion, unknown key, or revoked key is rejected.
2. Exact idempotent enrollment retry returns the original record; changed payload under the same change ID conflicts.
3. Stale expected revision cannot overwrite a newer lifecycle state.
4. Duplicate tenant ID, identifier reuse after retirement, and mutation of tenant ID are rejected.
5. Capacity 500 accepts the final allowed entry; entry 501 fails without partial event/current-state writes.
6. Event update/delete/replace attempts fail.
7. Snapshot pages are deterministic and contain no duplicates or omissions at a fixed revision.
8. Cursor tampering, cross-snapshot replay, changed page size, and invalid cursor are rejected before enumeration.
9. Suspension between page creation and dispatch prevents the remote call.
10. Registry outage, corrupt row, or unknown lifecycle state produces zero dispatches.
11. Duplicate scheduled delivery produces one logical per-tenant/window operation.
12. Lost response after remote success recovers from authoritative reconciliation evidence without duplicate side effects.
13. A tenant returning pending/failed/hasMore is not marked complete.
14. One tenant failure does not exceed retry/concurrency limits or starve bounded later work.
15. Pause prevents new dispatch; it does not falsely report cancellation of in-flight work.
16. Staging and Production registries, keys, bindings, and migrations cannot cross-read or cross-write.
17. Legacy allowlist import rejects unapproved, extra, missing, duplicate, or malformed IDs.
18. No registry operation changes TenantDirectory membership or claims global revocation.

## 10. Acceptance gates before implementation or Cron

All gates require exact-commit evidence:

- owner-approved initial tenant inventory and lifecycle policy;
- threat model and independent hostile review of the registry authority and signer;
- schema migration, rollback, and corruption-recovery design;
- RED tests for the full matrix above;
- proof that scheduler authorization is narrower than registry read access;
- Staging-only synthetic enrollment, pause, pagination, reconciliation, lost-response recovery, and retirement exercise;
- operational metrics/alerts for stale pages, pending/unknown work, retries, capacity, and registry health;
- verified rollback that disables fan-out without deleting audit history;
- separate approval for Cron enablement and any Staging mutation.

Until these gates pass, do not implement automatic tenant fan-out, create a Cron Trigger, provision secrets, change live tenant scope, or deploy. The existing authenticated manual `reconcile` endpoint remains the only supported operation.

## 11. Decision record

**Decision for this change:** accept this document as a proposed design boundary only. No registry runtime, scheduler, Cron, secret, binding, tenant enrollment, staging mutation, merge, or deployment is authorized by this document.
