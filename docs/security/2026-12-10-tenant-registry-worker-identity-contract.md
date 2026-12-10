# TenantRegistry Worker Identity and Outbox Lease Ownership Contract

**Status:** Design gate; implementation intentionally blocked  
**Date:** 2026-12-10  
**Applies to:** PR #618, TenantDirectory Registry operation outbox  
**Reviewed source head:** `ea6b39dc62f1ee79d7e1428440a2b6dd4296fcd5`

## 1. Decision

Do not implement Registry outbox claim, lease ownership, expired-lease reclamation, ACK, or scope-lock release until the claimant identity model is proven.

The current `claimRegistryOperationOutbox` assertion is a narrowly scoped service capability, not proof of a distinct runtime worker identity. Its test fixture uses `sub = orchestrator-ledger`. The current TenantDirectory call sites verify service assertions for `issueMembershipAssertion`, `reserveExecutionStart`, and `reserveLeaseRenewal`; no Registry outbox claim consumer exists.

A value supplied as `workerId` is not authenticated merely because it is included in a request or copied into a newly signed downstream assertion.

## 2. Existing trust boundaries observed at the reviewed head

1. `createAgentWorkerAssertion()` mints HMAC assertions from the configured Ledger worker assertion key ring. The helper accepts a `subject` argument; it does not independently resolve that subject against a worker registry.
2. Existing agent-facing Ledger methods accept a worker identity and verify the caller's assertion with that identity as the expected subject. For example, completion-review and lease-renewal paths bind the assertion subject to the supplied `workerId`, then validate task assignment and lease ownership against Ledger state.
3. Ledger-to-TenantDirectory reservation assertions use the fixed service subject `orchestrator-ledger`. This is appropriate for a Ledger service action, but it does not distinguish multiple downstream runtime workers.
4. The Registry claim capability currently binds tenant/project/task, operation/outbox IDs, claim request ID, request digest, and bounded lease duration. It does not carry an authenticated worker principal or a delegation proof.
5. TenantDirectory has no Registry outbox claim consumer at this head. Its current outbox transition guard also does not permit expired LEASED -> LEASED reclamation with a higher claim generation.

These observations are limited to the exact reviewed PR head; they are not claims about uninspected deployment configuration or other branches.

## 3. Permitted identity models

Choose exactly one model before schema or consumer implementation.

### Model A — authenticated per-worker ownership

The claimant must present a worker assertion whose subject is a stable worker principal. The trusted Ledger boundary must:

- Verify issuer, audience, role, operation, tenant, project, task, expiry, signature, and one-time JTI using the configured worker key policy.
- Confirm the worker principal is registered/authorized for the requested operation and tenant/project scope; task assignment and active lease checks are required where the operation is task-bound.
- Derive the downstream `actorWorkerId` only from verified assertion output, never from an untrusted request field.
- Mint a purpose-bound TenantDirectory assertion that retains `sub = orchestrator-ledger` as the signing service and separately binds `actorWorkerId`, source assertion JTI/digest, claim request ID, operation/outbox IDs, request digest, and lease duration.
- Ensure the TenantDirectory verifier requires the complete claim set for this operation and returns the verified actor identity as immutable output.
- Define worker enrollment, uniqueness, key rotation/revocation, disablement, and identity reuse policy.

A copied token presented as a different worker must fail. A service assertion must not be reinterpreted as a worker assertion.

### Model B — explicitly single service claimant

If the system intentionally has one logical Registry outbox dispatcher, do not claim per-process or per-instance ownership. Define the owner as a service principal and enforce one logical active claim through durable fencing:

- One authoritative dispatcher identity and one signer-controlled credential scope.
- Atomic singleton lease acquisition/renewal in the authority that owns the outbox.
- Monotonic fencing generation checked on every state transition.
- A stale process cannot ACK, UNKNOWN, reclaim, or otherwise mutate state after losing the singleton lease.
- The system documentation must state that this is service-level ownership, not distinct worker identity.

A constant service subject must never be written into a column described as a unique worker ID.

## 4. Required claim and lease invariants

Whichever model is selected:

- Bind tenant, environment, project, task (if applicable), operation ID, outbox ID, attempt number, request digest, claim request ID, actor identity, and lease duration.
- Persist the exact claim request identity and owner model needed for deterministic replay and audit.
- Use a monotonic claim generation as a fencing token.
- A replay of the same claim request returns the same immutable claim result; a different request cannot inherit the prior owner's lease.
- Reclamation is allowed only after trusted time establishes expiry and the atomic transition increments the generation. The old generation becomes permanently stale.
- Lease expiry is not evidence that downstream work did not happen. It must not create a new logical operation, ACK, terminal receipt, or release a scope lock.
- ACK requires validated downstream terminal evidence bound to the exact operation, attempt, request digest, and claim generation.
- Ambiguous delivery transitions to UNKNOWN/operator hold and preserves the cross-window fence until authoritative reconciliation or auditable adjudication.

## 5. RED test matrix — mandatory before implementation

| Test | Expected result |
|---|---|
| Caller supplies another worker's ID while presenting its own assertion | Reject; no rows changed |
| Assertion subject differs from registered worker identity | Reject |
| Worker assertion from another tenant/project is replayed | Reject |
| Same token is presented as two different workers | Reject |
| Service assertion is passed as a worker assertion | Reject |
| Worker is disabled/revoked after assertion issuance but before claim commit | Reject at commit boundary |
| Exact claim request is replayed by the same authenticated principal | Return original claim/generation; no duplicate attempt |
| Different principal replays the same claim request | Reject or return non-sensitive conflict; never transfer ownership |
| Expired lease is reclaimed by a new principal | New generation atomically fences old principal |
| Old owner ACKs after generation changes | Reject; no terminal mutation |
| Clock moves backwards or lease expiry is ambiguous | Fail closed; do not reclaim |
| Crash after claim commit but before dispatch | Recover same operation/attempt; no duplicate logical effect |
| Timeout or lost downstream response | UNKNOWN/reconcile; no synthetic ACK or scope release |

Each rejection test must assert zero partial writes and preserve immutable event/receipt consistency.

## 6. Implementation sequence after design approval

1. Record the chosen identity model and its authoritative trust source.
2. Add RED tests at both Ledger signer boundary and TenantDirectory verifier boundary.
3. Implement only the assertion contract and signer/verifier changes; run focused Node and Cloudflare Durable Object tests.
4. Add durable owner/request fields and migration only after the assertion tests pass.
5. Add atomic claim and same-operation lease reclaim transitions with generation fencing.
6. Add downstream delivery/reconciliation and terminal receipt validation.
7. Integrate the Directory outbox consumer with Scheduler/Executor only after contract-level tests pass.
8. Keep PR #618 Draft until PR #603 and the Registry path share one verified admission/identity/result contract.

## 7. Explicit non-goals and release gates

This document does not authorize or implement a claim consumer, migration, ACK path, automatic retry, scope-lock release, merge, staging execution, or production deployment.

PR #618 remains Draft. Passing CI for the current source head does not satisfy this design gate. The source branch must be re-reviewed after any implementation change.
