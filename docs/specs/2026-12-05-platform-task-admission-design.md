# Platform Task Admission — Independent Signer Specification

- **Date:** 2026-12-05
- **Status:** Owner-approved architecture; implementation NOT ESTABLISHED
- **Architecture:** B — Independent Platform Admission Signer
- **Authority scope:** Platform-global Scheduler control plane; tenant/project data-plane isolation remains mandatory
- **Production authorization:** NONE
- **Deployment authorization:** NONE

## 1. Purpose and non-goals

This specification defines a verifiable authorization chain for creating one exact Task. It does not grant the Scheduler unrestricted tenant data access, make the Executor Gateway an authority, merge repositories, create a distributed ACID transaction, or promise exactly-once external side effects.

The existing Tenant Execution Start signer is a separate security domain. Its Worker, keys, bindings, claims, and protocol are not reused as the Platform Task Admission signer.

## 2. Authorities and trust boundaries

| Component | Sole responsibility | Must not |
|---|---|---|
| Platform Scheduler | Coordinate an admission request and prove workload identity | Assert tenant membership or mint final grants |
| TenantDirectory | Evaluate current membership and project policy; issue a signed decision receipt | Issue platform-global Scheduler authority |
| Platform Admission Signer | Verify Scheduler proof and Directory receipt; issue a short-lived Grant | Create Tasks, assign Leases, or decide membership |
| OrchestratorLedger | Verify and consume Grant atomically with Task state | Mint grants or infer authorization from request metadata |
| MCP Hub / Executor Gateway | Typed client / constrained Ledger consumer | Hold Admission private keys or self-assert Scheduler identity |

Service Binding is transport isolation, not by itself cryptographic caller authentication. The Scheduler proof must be independently verifiable by the Signer and bound to the exact request digest.

## 3. Canonical request

The Scheduler constructs one canonical request object before obtaining the Directory decision:

- `version`: contract version.
- `principalId`: authenticated initiating principal or approved system principal.
- `tenantId`, `projectId`: exact target scope.
- `taskId`: stable Task identifier.
- `action`: fixed operation identifier, initially `task.create`.
- `resourceDigest`: SHA-256 digest of canonical resource scope.
- `taskDigest`: SHA-256 digest of the complete canonical Task payload excluding transport-only fields.
- `inputHash`: SHA-256 digest of canonical execution input.
- `idempotencyKeyDigest`: SHA-256 digest of the scoped idempotency key.
- `correlationId`, `admissionId`: stable workflow identifiers.

Canonicalization is versioned. The implementation must use the existing repository canonicalization primitive only after confirming its exact behavior and cross-runtime compatibility. It must not introduce a second subtly different JSON canonicalizer. Unknown fields, duplicate semantic representations, invalid Unicode, non-finite numbers, and unsupported versions must be handled by explicit contract rules and tests.

## 4. Scheduler Workload Assertion

The Scheduler Assertion is a signed, short-lived, one-operation proof. Required claims:

```json
{
  "version": 1,
  "issuer": "platform-scheduler",
  "audience": "platform-admission-signer",
  "subject": "orchestrator-scheduler",
  "operation": "issueTaskAdmission",
  "requestDigest": "sha256:<64-lowercase-hex>",
  "tenantId": "<tenant>",
  "projectId": "<project>",
  "taskId": "<task>",
  "admissionId": "<admission>",
  "iat": 0,
  "exp": 0,
  "jti": "<unique-assertion-id>",
  "keyId": "<scheduler-key-id>"
}
```

Validation:
1. The Scheduler public-key set is loaded only from Signer-owned trusted configuration/registry; the request body may carry the assertion token but never an authoritative public-key set.
2. Signature and key status are verified against the Scheduler trust set.
3. Issuer, audience, subject, and operation must match fixed policy.
4. Request digest and all repeated scope claims must equal the canonical request.
5. Issue/expiry window and maximum lifetime are enforced.
6. JTI replay is rejected at the Signer issuance boundary.
7. A caller-supplied identity field or a static helper allowlist is not proof of actual Scheduler provenance. The source of the assertion key and invocation path must be separately authenticated and threat-reviewed.



### 4.1 Trusted Scheduler deployment boundary

The Scheduler Assertion MUST use an asymmetric Ed25519 workload keypair. The private key is available only to a dedicated Scheduler Worker deployment whose entrypoint has no public `fetch` handler, no public route, and no webhook-triggered path. It is invoked only by the platform-controlled scheduled Workflow/Cron mechanism. The Platform Admission Signer stores only the Scheduler public-key set and verifies the assertion; it must never possess the Scheduler private key. The Scheduler private key is provisioned as a protected Worker secret only in the Scheduler deployment and is never placed in the public connector Worker or repository.

The scheduled Workflow must require platform-generated schedule metadata and reject API/event-triggered invocations without that metadata. The Scheduler signs the exact canonical request digest and fixed operation, tenant/project/task/admission identifiers, audience, issuer, issue/expiry window, key ID, and unique JTI. The Signer verifies the Ed25519 signature and the expected scheduled-workflow identity. The public connector Worker must not have a code path or key material that can mint Scheduler Assertions.

A Service Binding is used only as a private transport path to the Signer. It is not itself proof of caller identity, and Cloudflare Access context must not be assumed to propagate through it. The Signer accepts only a valid Scheduler Assertion and Directory Receipt, regardless of transport. Any future change to the Scheduler deployment entrypoint, routes, triggers, key access, or binding is a security-sensitive change requiring hostile review.

## 5. TenantDirectory Policy Decision Receipt

TenantDirectory evaluates the current membership and project policy at its own authority boundary. An `allow` receipt is signed using a Directory-specific key and is addressed to the Platform Admission Signer.

Required claims:

```json
{
  "version": 1,
  "issuer": "tenant-directory",
  "audience": "platform-admission-signer",
  "decision": "allow",
  "principalId": "<principal>",
  "tenantId": "<tenant>",
  "projectId": "<project>",
  "membershipId": "<membership>",
  "membershipVersion": 1,
  "policyScopeEpoch": 1,
  "policyRuleVersion": "<policy-version>",
  "policyDecisionId": "<decision-id>",
  "action": "task.create",
  "resourceDigest": "sha256:<64-lowercase-hex>",
  "taskDigest": "sha256:<64-lowercase-hex>",
  "requestDigest": "sha256:<64-lowercase-hex>",
  "iat": 0,
  "exp": 0,
  "jti": "<unique-receipt-id>",
  "keyId": "<directory-key-id>"
}
```

A receipt is not accepted merely because its JSON fields look correct. Signer verifies its signature, issuer, audience, key status, time bounds, exact request binding, and replay identity. Deny decisions are not signable as admission authority. Membership and policy mutation races must be resolved at the Directory authority's linearization point; the receipt's policy epoch/version makes the decision auditable but does not retroactively revoke a Task already committed.

## 6. Platform Task Admission Grant

The independent Signer issues a Grant only after both proofs validate.

Required claims:
- `version`, `issuer=platform-admission-signer`, `audience=orchestrator-ledger`, `subject`.
- `authority=platform-global-scheduler`.
- `tenantId`, `projectId`, `taskId`, `taskDigest`, `action`, `resourceDigest`, `inputHash`, `idempotencyKeyDigest`.
- `membershipId`, `membershipVersion`, `policyScopeEpoch`, `policyRuleVersion`, `policyDecisionId`.
- `schedulerAssertionDigest`, `directoryReceiptDigest`, `requestDigest`.
- `requestDigest`, `schedulerAssertionDigest`, `directoryReceiptDigest`.
- `admissionId`, `iat`, `exp`, `jti`, `keyId`.

The signature algorithm is Ed25519. The Grant lifetime is short and bounded by the policy receipt's remaining lifetime and the configured maximum. A Grant cannot be widened, retargeted, renewed by the consumer, or reused for another Task. The Ledger recomputes `requestDigest` from the canonical principal/tenant/project/task/action/resource/idempotency/input/admission tuple, validates exact claim equality against its canonical Task object, and checks that both proof digests are well-formed SHA-256 values covered by the Signer signature.

## 7. Signer API and persistence contract

The internal issuance API is versioned and accepts the canonical request plus the two signed proofs. It returns either a signed Grant and stable issuance receipt or a stable fail-closed error.

Stable error families:
- `SCHEDULER_PROOF_INVALID`
- `SCHEDULER_PROOF_REPLAYED`
- `DIRECTORY_RECEIPT_INVALID`
- `DIRECTORY_DECISION_DENIED`
- `DIRECTORY_RECEIPT_STALE`
- `ADMISSION_SCOPE_MISMATCH`
- `ADMISSION_IDEMPOTENCY_CONFLICT`
- `ADMISSION_KEY_NOT_ACTIVE`
- `ADMISSION_KEY_REVOKED`
- `ADMISSION_SIGNER_UNAVAILABLE`
- `ADMISSION_ISSUANCE_RECOVERY_REQUIRED`

The issuance registry must persist a unique admission identity, canonical request digest, proof digests, issuance state, key ID, Grant digest, timestamps, and terminal reason. It must not persist private keys or raw bearer credentials. Raw Grant retention is minimized; if a retry needs the same token, the design must explicitly protect and bound that recoverable material rather than logging it.

Issuance state transitions:
- `RESERVED → SIGNED`
- `RESERVED → EXPIRED`
- `RESERVED → REJECTED`
- `SIGNED → REVOKED` only through an explicit revocation event/policy
- Any ambiguous post-sign crash enters deterministic recovery; it must not mint a different Grant for the same admission identity.

A same-ID/same-digest retry is idempotent. Same ID/different digest is rejected. Concurrent requests must serialize at the issuance registry's unique constraint/transaction boundary.

## 8. Key lifecycle

Platform Admission keys are independent of TenantDirectory and Execution Start keys.

States:
- `PREACTIVE`: not accepted for signing or verification.
- `ACTIVE`: signing and verification permitted.
- `VERIFY_ONLY`: no new signing; existing unexpired Grants may be verified.
- `REVOKED`: signing and verification rejected.
- `COMPROMISED`: emergency incident state; all Grants under the key are rejected.

Routine rotation follows `ACTIVE → VERIFY_ONLY → REVOKED`. Keyset versions must be monotonic and rollback-resistant. Emergency revocation requires a measured maximum propagation bound and fail-closed behavior when the consumer cannot establish current revocation status. An unbounded stale cache is not acceptable. Key generation, secret provisioning, and Cloudflare binding mutation are outside this source-only work authorization.

## 9. Ledger atomic consumption

The Ledger performs cryptographic verification before entering its local transaction, then rechecks all time and state-sensitive conditions inside the transaction. In the same SQLite transaction it must:
1. Recheck effective clock and Grant expiry/future skew.
2. Check Grant issuer, audience, key status snapshot/version, and exact canonical Task binding.
3. Consume Grant JTI exactly once.
4. Enforce unique admission ID, Task ID, and scoped idempotency semantics.
5. Insert Task and immutable Admission Receipt.
6. Synchronize Claim Candidate.
7. Insert the Task-admitted Outbox event.
8. Consume the Scheduler assertion if its one-time consumption is Ledger-owned by contract.
9. Commit once; any exception rolls back every write.

The exact ownership of Scheduler Assertion replay state must be singular. It must not be consumed independently by two authorities without a defined recovery protocol. If any existing code already consumes a related assertion, preserve its behavior only after proving the intended issuer and transaction boundary.

No distributed transaction is implied across Scheduler, Directory, Signer, and Ledger. Each boundary uses durable intent, stable IDs, bounded retries, explicit acknowledgements, and reconciliation. External execution side effects remain at-least-once/idempotent unless a downstream provider contract proves otherwise.

## 10. Hostile acceptance matrix

| ID | Attack/fault | Required assertion |
|---|---|---|
| PTA-01 | Forged Scheduler signature | Signer rejects; no issuance row reaches SIGNED |
| PTA-02 | Valid assertion with wrong audience/operation | Reject |
| PTA-03 | Caller spoofs Scheduler identity in HTTP/MCP/body | No authority granted |
| PTA-04 | Replayed Scheduler JTI | Reject duplicate |
| PTA-05 | Forged Directory receipt | Reject |
| PTA-06 | Deny/stale/expired Directory receipt | Reject |
| PTA-07 | Receipt from another tenant/project/principal | Reject |
| PTA-08 | Task/resource/input/idempotency digest substitution | Reject |
| PTA-09 | Grant expired or issued in future | Ledger rejects |
| PTA-10 | Grant replay, including concurrent replay | Exactly one Ledger commit |
| PTA-11 | Duplicate admission ID with changed digest | Conflict; no partial mutation |
| PTA-12 | Concurrent same-ID issuance | One deterministic issuance result |
| PTA-13 | Crash after reservation, before signing | Recover same operation or terminal reject |
| PTA-14 | Crash after signing, before acknowledgement | Retry returns same bounded result; no second grant |
| PTA-15 | Signer unavailable | Fail closed; no Task creation |
| PTA-16 | Key rotation during issuance/consumption | Defined version/fence outcome |
| PTA-17 | Emergency key revocation | Revoked key grants rejected within measured bound |
| PTA-18 | Keyset rollback | Reject stale version |
| PTA-19 | SQL failure after each Ledger write | All Task/Receipt/Candidate/Outbox/JTI writes rollback |
| PTA-20 | Clock rollback/skew | Reject or use monotonic effective clock; never extend validity |
| PTA-21 | Tenant membership/policy mutation race | Directory linearization and policy fence are respected |
| PTA-22 | Cross-repository producer/consumer schema drift | Contract CI fails before candidate acceptance |

Every test must name the production defect it detects, use the highest practical real seam, and record a true red result before implementation. A passing fixture that calls a grant-construction helper with test private keys proves only verifier behavior, not production grant issuance or key custody.

## 11. Implementation sequence

1. Reconcile existing PR #557 and #426 source behavior against this contract and ADR-002; do not merge/cherry-pick either branch wholesale.
2. Add contract tests and observe red for missing independent Platform Admission issuance and provenance verification.
3. Implement Scheduler assertion verification and Directory receipt verification at the Signer boundary.
4. Implement isolated Signer key registry and issuance registry with concurrency/recovery tests.
5. Wire the real Scheduler orchestration path to Directory → Signer → Ledger without public exposure.
6. Extend Ledger tests for Grant/JTI atomic consumption and rollback.
7. Run exact-head CI, secret-history scan, and independent hostile review.
8. Keep all Cloudflare bindings, secrets, namespaces, migrations, deployment, and Production operations untouched.

## 12. Release gates

GO requires all PTA tests, exact-head CI and secret-history scan, immutable cross-repository contract tests, independent hostile review, and explicit runtime evidence collected under a separately authorized read-only procedure. Any missing or stale evidence is UNKNOWN and results in NO-GO. This specification itself is not evidence that implementation or runtime deployment exists.
