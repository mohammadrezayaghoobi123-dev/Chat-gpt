# Tenant Registry Design Amendments — Recommended v1 Contract

Date: 2026-12-08
Parent design: docs/architecture/2026-12-07-tenant-registry-design.md
Hostile review: docs/security/2026-12-08-tenant-registry-hostile-review.md
Reviewed implementation baseline: 7ce3a019b1906d729fb6c335df83a1ec3cdbf53f
Status: Proposed normative amendments for review; no runtime implementation or deployment authorization.

## 1. Decisions recommended for v1

This document resolves the design ambiguities identified in the hostile review with conservative defaults suitable for the proposed 500-tenant ceiling. These are design recommendations, not claims that the current repository implements them.

| Topic | Recommended v1 decision | Safety property |
|---|---|---|
| Snapshot model | Immutable materialized snapshot manifest in TenantRegistry DO storage | Stable pagination despite concurrent lifecycle changes |
| Suspension | active -> suspending -> suspended; suspension is effective only after all pre-fence permits are terminal or authoritatively reconciled | No new permit after the fence; no false claim that in-flight work was cancelled |
| Retirement | active/suspended -> retiring -> retired, using the same permit fence and drain protocol | Tombstone only after all prior work is terminal |
| Operator assertion | JTI consumption, mutation, and append-only event in one Registry storage transaction | No replay after commit and no orphaned JTI on rollback |
| Provisioning evidence | Dedicated, environment-bound signed attestation | Digest is not mistaken for authenticity |
| Operation identity | Stable per tenant/environment/type/scheduled-window ID, independent of registry revision | Revision changes do not create duplicate logical work |
| Run-state owner | TenantRegistry DO owns durable operation and permit state | One authoritative scheduler recovery ledger |

## 2. Snapshot manifest protocol

### 2.1 Creation

At the proposed 500-record capacity, v1 should use an immutable materialized manifest rather than reconstructing an as-of view from mutable current-state rows.

A snapshot creation transaction must:

1. Read the current registry revision and the complete bounded tenant catalog.
2. Select tenant IDs according to the requested, versioned filter.
3. Sort IDs deterministically.
4. Persist one immutable snapshot record containing snapshot ID, environment, registry revision, filter version, page size ceiling, ordered tenant IDs, content digest, creation time, expiry, and policy version.
5. Commit the snapshot record atomically with the observed revision.

The manifest stores tenant IDs and non-secret metadata only. It must not contain credentials, personal data, raw provisioning evidence, or signed operator assertions.

The transaction must reject catalog overflow, malformed tenant records, duplicate IDs, unknown lifecycle states, or storage errors. It must never truncate the manifest or silently switch to a newer snapshot.

### 2.2 Pagination and cursor

The opaque authenticated cursor binds:
- snapshot ID and content digest;
- environment and tenant scope;
- last returned tenant ID or a validated index;
- page size and filter version;
- cursor format version and authentication tag.

Pages read only the immutable manifest. A cursor from another snapshot, environment, filter, scope, or page size is rejected before enumeration. An expired or missing snapshot fails closed; it does not fall back to the latest registry state.

Use a short policy-bounded TTL and bounded concurrent snapshot count. Cleanup must be idempotent and must not delete an unexpired snapshot referenced by an active run. Snapshot creation, expiry, cleanup, and crash recovery require RED tests before implementation.

### 2.3 Authorization revalidation

A snapshot is a stable enumeration artifact, not an authorization lease. Immediately before each dispatch, the Registry must re-read the current tenant record and confirm:
- lifecycle state is active;
- reconciliation is enabled;
- the tenant ID and environment match;
- the current registry revision satisfies the operation's authorization precondition;
- the global scheduler pause is not set.

A stale snapshot may still contain a tenant that has since been suspended. The manifest remains unchanged, but dispatch is denied.

## 3. Dispatch permit and suspension fence

### 3.1 Permit issuance

TenantRegistry serializes permit issuance and lifecycle mutations. A permit record contains:
- unique permit ID;
- stable operation ID;
- tenant ID and environment;
- lifecycle revision and policy version;
- scheduled window and operation type;
- canonical request digest;
- issued/expiry timestamps;
- state and downstream receipt reference.

Permit issuance is allowed only when the tenant is active, reconciliation is enabled, the global pause is false, and no conflicting operation is already non-terminal for the same stable operation ID.

The Registry transaction creates the permit and durable operation record atomically. No external call is made inside that storage transaction.

### 3.2 Suspension semantics

A suspension request atomically transitions active -> suspending and prevents all new permits. It does not claim that previously issued permits have been cancelled.

The tenant becomes suspended only when every pre-fence permit is:
- completed with a validated downstream receipt;
- failed with an authoritative terminal result; or
- cancelled with an authoritative cancellation acknowledgement before dispatch.

An unknown permit blocks finalization. A local timeout or lease expiry alone is not proof that the remote call did not start. Unknown work remains visible and requires receipt reconciliation or explicit operator adjudication.

This gives a precise guarantee: once the Registry reports suspended, no pre-fence work remains unresolved and no new permit can be issued. Work may still begin while the tenant is suspending if its permit was issued before the fence; this limitation is explicit and must not be hidden behind an immediate-suspension status label.

### 3.3 Downstream consumption and idempotency

The downstream caller validates the signed permit immediately before dispatch, including issuer, audience, environment, tenant, operation ID, permit ID, revision, request digest, expiry, and policy version.

The downstream boundary must persist a one-time permit/operation acceptance record before triggering the side effect. A duplicate exact operation ID returns or reconciles the existing result; changed payload under the same ID conflicts.

After remote success, the caller records the authoritative receipt in the Registry. A crash or timeout between acceptance and receipt persistence leaves the operation unknown. Recovery queries the downstream receipt by stable operation ID before any retry. It must not create a second logical operation.

## 4. Stable operation identity and durable run state

The stable operation ID is derived from canonical, versioned fields:
- environment;
- tenant ID;
- operation type;
- scheduler namespace;
- scheduled window.

Registry revision is not part of this identity. The current revision is bound separately into the permit and revalidated before dispatch.

TenantRegistry owns the durable run-state ledger. Each operation record has a unique stable operation ID and stores the request digest, tenant ID, environment, scheduled window, authorization revision, permit lineage, attempt number, state, and receipt/evidence references. It never stores bearer tokens or signed assertions.

Allowed state transitions are explicit and monotonic: queued -> permitted -> dispatched -> completed, with retryable_failure and unknown branches. A transition from unknown requires authoritative receipt reconciliation or an auditable operator decision; it is not automatically retried as a new operation.

A duplicate scheduler delivery must converge on the same operation record and permit lineage. A completed operation is not repeated in the same window. A registry revision change blocks stale dispatch but does not create a new operation identity.

## 5. Assertion and audit transaction

For every privileged Registry mutation, one storage transaction must:
1. Validate issuer, audience, operation, actor, target tenant, expected revision, key ID, time bounds, canonical request digest, and environment.
2. Reject a previously consumed assertion JTI.
3. Bind change_id to the canonical semantic payload digest.
4. Persist JTI consumption, lifecycle mutation, and append-only event together.
5. Commit or roll back all three effects atomically.

An exact semantic retry with the same change_id and digest returns the original immutable result. The same change_id with a different digest conflicts. A fresh signed assertion does not create a second business operation when the semantic operation identity is unchanged.

This follows the existing OrchestratorLedger pattern at the design level; TenantRegistry must have its own storage authority and key purpose.

## 6. Provisioning attestation

A provisioning_evidence_digest is only an integrity commitment. Enrollment requires a separately authenticated attestation whose signed claims include:
- issuer and audience;
- tenant ID and exact environment;
- namespace and binding identity;
- policy version;
- unique evidence ID;
- issue and expiry times;
- digest of the non-secret evidence payload.

The Registry verifies the signature and the dedicated environment-specific trust policy. Staging evidence is invalid for Production. Registry mutation assertions, TenantDirectory admin assertions, MCP tokens, worker assertions, and Ledger transition keys are not interchangeable with provisioning attestation keys.

The attestation proves who asserted the provisioning checks and which claims were signed; it does not turn an untrusted source's claim into a truth. The allowed issuer must be the authoritative provisioning verifier, and the verifier's evidence checks must be independently specified and tested.

## 7. Retirement and tombstone

Retirement atomically transitions the tenant to retiring and fences new permits. It then drains or reconciles every permit and operation issued before the fence. The final retired transition is permitted only when a transactional check confirms no active, pending, or unknown operation remains.

Retired tenant IDs remain permanent tombstones. Identity reuse, reactivation, namespace reassignment, or deletion of audit history is rejected. Retirement never silently changes TenantDirectory membership and never claims a membership revocation occurred.

## 8. Required RED tests

The 20 tests in the hostile review remain mandatory. The following mapping ties them to the proposed contract:

- Snapshot: REG-SNP-01 through REG-SNP-03.
- Permit and suspension: REG-DSP-01 through REG-DSP-04.
- Assertion and mutation atomicity: REG-AUTH-01 through REG-AUTH-04.
- Provisioning evidence: REG-EVD-01 and REG-EVD-02.
- Operation identity and recovery: REG-IDM-01, REG-IDM-02, REG-RUN-01, and REG-RUN-02.
- Retirement and audit: REG-RET-01, REG-RET-02, and REG-AUD-01.

Before implementation, each test must be observed failing for the intended invariant. Tests must include transaction abort, concurrent permit/suspension races, snapshot creation during mutation, replay with altered payload, lost response after remote success, stale receipt, clock skew, and cross-environment evidence substitution.

## 9. Remaining approval gates

The recommended v1 defaults above are submitted for review. They do not authorize runtime implementation.

Before code work begins, approve or revise:
1. The materialized snapshot manifest strategy and its retention/capacity policy.
2. The drain-before-effective suspension semantics, including the explicit suspending state.
3. The downstream one-time permit acceptance and receipt protocol.
4. The authoritative provisioning verifier and its trust boundary.

After these decisions, implementation proceeds test-first in atomic commits: schema/event authority, assertion transaction, snapshot/cursor, operation ledger, permits and drain, provisioning attestation, then bounded scheduler. Cron, Staging mutation, Production mutation, merge, and deployment remain separate approvals.
