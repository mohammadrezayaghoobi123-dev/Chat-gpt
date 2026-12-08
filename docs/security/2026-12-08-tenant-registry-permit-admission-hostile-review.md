# Tenant Registry Permit Admission Hostile Review

Date: 2026-12-08  
Reviewed implementation HEAD: `e8afe188a57f665b93c247348811f84b3d20edc1`  
PR: #618  
Review type: implementation-level hostile review; no production authorization.

## Scope

Reviewed the new `reservePermitAdmission` path, schema v4 admission roots, lifecycle/revision/pause/policy fences, assertion replay behavior, cross-window scope uniqueness, and the boundary between Registry admission and downstream TenantDirectory execution.

The review is limited to the exact implementation HEAD above. The later CI evidence below is tied to that same HEAD.

## Positive controls verified

- A dedicated `tenant-registry-permit-admitter` assertion subject is restricted to `reservePermitAdmission`; it cannot reuse the provisioner subject's lifecycle operations.
- The assertion binds environment, tenant, operation, and canonical request digest.
- The Registry transaction checks schema integrity and stored environment before any write.
- New admission requires tenant lifecycle `active`, exact tenant revision, policy version, pause epoch, and permit-key policy revision.
- The scope lookup and admission insert execute inside the same Durable Object SQLite transaction as the tenant lifecycle transition, so the lifecycle race has one serialization authority.
- The append-only admission root, event, change receipt, and assertion JTI are committed atomically.
- Exact operation replay cross-checks the immutable root, receipt, event, and JTI result; substituted identity or content fails closed.
- The implementation explicitly returns `permitSigningEnabled: false` and `permitIssued: false`. It does not mint a permit or dispatch downstream work.
- The test suite covers active admission, suspension denial, stale revision, replay/substitution, cross-window scope blocking, and admission-vs-suspension serialization.

## Findings

| ID | Finding | Severity | Disposition |
|---|---|---:|---|
| HR-PA-01 | The cross-window scope fence is permanent: the full unique index on `(tenant_id, operation_type, scheduler_namespace)` covers every append-only admission row, and no terminal-resolution path releases the scope. A later scheduled window is blocked even after the first operation has completed. | High | OPEN — functional blocker |
| HR-PA-02 | The Registry has no validated TenantDirectory operation-status/terminal-receipt interface in this implementation. Existing TenantDirectory execution-start reservation records are not the Registry parent-operation receipt contract defined by the approved design. | Critical | OPEN — integration prerequisite |
| HR-PA-03 | Releasing a scope on timeout, permit expiry alone, missing response, outbox lease expiry, or a not-found result before the authoritative time barrier would permit duplicate or overlapping effects. | Critical | Resolved by retaining the lock; no unsafe release path is present. |

## Required correction for HR-PA-01 / HR-PA-02

Do not weaken the unique index or delete/modify append-only admission roots to make later windows pass. The approved design requires the scope fence to remain held until a validated terminal receipt or auditable operator adjudication with explicit evidence.

The next implementation slice must establish, before adding any release path:

1. A TenantDirectory-owned durable logical operation root keyed by stable operation ID and request digest.
2. Append-only attempt and acceptance records committed atomically with the Directory outbox and event.
3. An authenticated receipt/status response bound to environment, tenant, operation ID, request digest, acceptance ID, attempt, and terminal state.
4. Registry-side verification and durable receipt persistence before terminalizing the operation and releasing its scope.
5. Explicit handling of `COMPLETED`, `FAILED_NO_EFFECT`, `FAILED_PARTIAL`, `CANCELLED_NO_EFFECT`, and time-barrier-qualified `NOT_ACCEPTED`. `ACCEPTED`, `RUNNING`, `UNKNOWN`, and partial outcomes do not release the fence.
6. A monotonic downstream high-water barrier for `NOT_ACCEPTED`; a pre-barrier not-found response remains unknown.
7. Adversarial tests for lost responses, delayed delivery, replay, stale receipts, altered digests, unknown/partial outcomes, concurrent windows, and exact terminal replay.

A mutable `resolved_at` column by itself is insufficient: it would make the scope releasable without proving downstream terminality. A separate mutable active-scope projection may be introduced only if it is transactionally consistent with the append-only root/event history and its release is receipt-gated.

## Residual gates

- Permit signing, activation, and fan-out remain disabled.
- No Registry-to-TenantDirectory operation acceptance/status/terminal-receipt protocol is implemented.
- No authoritative drain evidence exists; `suspending → suspended` remains fail-closed.
- Provisioning attestation provenance and downstream permit-key policy acknowledgement remain unproven.
- The cross-window lock is safe but not yet operationally complete; repeated windows in the same scope remain blocked by design until the receipt integration is delivered.

## Exact-head verification

Reviewed implementation HEAD: `e8afe188a57f665b93c247348811f84b3d20edc1`

- Cloud Engineering Connector CI: PASS.
- Test files: 44 passed.
- Tests: 400 passed.
- JavaScript syntax and Wrangler configuration checks: PASS.
- Staging smoke: skipped; no staging execution is claimed.
- Full History Secret Scan: baseline PASS; 8,184 commits and approximately 24.69 MB scanned, no leaks.
- Gitleaks necessity matrix: `NECESSITY_NOT_RUN: UNKNOWN`; no allowlist-necessity PASS is claimed.
- Merge-resolution scan: complete; 205 examined, 204 eligible, 0 unsupported, 0 unscanned.
- Gitleaks Allowlist Integrity: 94 tests passed, 10 skipped in the separate job because the pinned Gitleaks binary is not installed there; validator passed.

## Decision

The lifecycle admission fence and durable permit-admission reservation are provisionally supported as a non-signing, non-dispatching slice. The cross-window scope lifecycle is not complete. HR-PA-01 and HR-PA-02 remain open and block claims that scheduled operation admission is end-to-end usable.

No merge, deploy, Main mutation, Staging/Production mutation, Cron enablement, real tenant enrollment, or secret provisioning was performed.
