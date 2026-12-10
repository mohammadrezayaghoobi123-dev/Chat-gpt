# Tenant Registry Lifecycle Implementation Hostile Review

Date: 2026-12-08
Reviewed implementation HEAD: `e7c9d3a03f50f77044412d9a2c851b830c11daa6`
PR: #618
Review type: implementation-level hostile review; no production authorization.

## Scope

Reviewed the TenantRegistry lifecycle transition implementation and its Cloudflare Durable Object tests. The review focused on revision fencing, assertion replay, atomic persistence, lifecycle bypass, suspension drain, retirement, and fail-closed behavior.

## Findings

| ID | Finding | Severity | Disposition |
|---|---|---:|---|
| HR-LC-01 | A stale tenant revision must not mutate lifecycle state, consume the assertion JTI, or append audit. | High | Resolved: compare expected revision before mutation; regression test asserts state, revision, and audit remain unchanged. |
| HR-LC-02 | Direct `active → suspended` bypasses the suspension admission fence. | Critical | Resolved: transition graph permits only `active → suspending`; direct bypass is rejected and tested. |
| HR-LC-03 | Finalizing `suspending → suspended` without authoritative terminal evidence for all pre-fence operations could strand accepted work or misstate suspension. | Critical | Resolved by fail-closed gating, not by implementing drain: finalization returns `TENANT_REGISTRY_TRANSITION_GATE_CLOSED`; test proves no state/revision/audit mutation. |
| HR-LC-04 | Retirement without a proven retirement fence, tombstone, and downstream reconciliation could permit identifier reuse or inconsistent authority. | High | Resolved by fail-closed gating: `retiring` and `retired` targets remain disabled. |
| HR-LC-05 | Depending on `sql.exec().changes` produced a false revision-conflict signal in the Cloudflare runtime. | Medium | Resolved: implementation verifies persisted lifecycle state and revision within the same transaction. |
| HR-LC-06 | JTI and semantic change replay must not return success when the durable change receipt is missing or disagrees with its audit event. | High | Resolved: both replay paths cross-check receipt identity/digest/result against the immutable event; adversarial tests remove the receipt or alter its serialized result while preserving schema guards, and both cases fail closed. |
| HR-LC-07 | Future permit issuance must enforce the same lifecycle fence and reject new permits after `active → suspending`. | Critical | OPEN / integration gate: permit issuance is not implemented in this slice. No permit signing, activation, or fan-out is enabled. |

## Positive controls verified

- Assertion scope binds subject, operation, environment, tenant ID, and canonical target digest.
- Assertion verification occurs before the synchronous SQLite transaction; no asynchronous work is performed inside the transaction.
- Expected tenant revision is checked before any mutation.
- JTI consumption, tenant state/revision update, catalog revision update, event append, and change receipt insertion share one SQLite transaction.
- A failed compare-and-set/read-back or append operation aborts the transaction.
- The event history uses the existing append-only and contiguous aggregate-revision guards.
- The only enabled transition is `active → suspending`; downstream completion states are intentionally unavailable.
- The suspension-finalization test was observed failing before the gate was implemented, then passed after the fail-closed change.
- JTI replay with a missing receipt and semantic replay with a forged receipt result were each observed failing before the replay consistency checks, then passed after the checks were implemented.

## Exact-head verification

Reviewed implementation HEAD: `e7c9d3a03f50f77044412d9a2c851b830c11daa6`

- Cloud Engineering Connector CI: PASS.
- Test files: 43 passed.
- Tests: 392 passed.
- JavaScript syntax and Wrangler configuration checks: PASS.
- Staging smoke: skipped; no staging execution is claimed.
- Full History Secret Scan for this exact head: pending at review time.
- Previous exact head `8f33323a5af95dce510689ddca1815512e2a585a`: workflow PASS; baseline Gitleaks scan reported 8,141 commits and approximately 24.62 MB scanned, with no leaks.
- Important limitation: that earlier scan explicitly reported `NECESSITY_NOT_RUN: UNKNOWN`; this result is not proof that legacy allowlist entries are necessary.

## Residual gates

1. Implement permit issuance integration so the lifecycle fence is enforced at the authoritative permit admission point.
2. Implement durable operation/permit roots and authoritative drain receipts before enabling `suspending → suspended`.
3. Implement retirement fencing and permanent tombstones before enabling retirement transitions.
4. Keep activation and fan-out disabled until provisioning attestation and downstream key-policy acknowledgement are demonstrated.

## Decision

The lifecycle admission-fence slice is provisionally supported for the single enabled transition `active → suspending`, subject to the open findings above. It is not production-ready and does not establish end-to-end suspension, retirement, permit revocation, or tenant activation.

No merge, deploy, Main mutation, Staging/Production mutation, Cron enablement, or real tenant enrollment was performed.
