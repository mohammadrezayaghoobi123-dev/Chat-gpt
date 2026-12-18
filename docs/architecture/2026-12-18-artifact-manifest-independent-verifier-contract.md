# Artifact Manifest and Independent Verifier Contract

- **Date:** 2026-12-18
- **Status:** Design contract / implementation NOT ESTABLISHED
- **Parent source:** `feat/executor-gateway-ledger-v32-reconciled-20261218` at `3ae6bdac5fb3b54a9c4b307e07908873a1ee19be`
- **Production authorization:** NONE
- **Merge / deployment authorization:** NONE
- **Scope:** Artifact evidence boundary between Executor Gateway, artifact storage, independent verifier, and OrchestratorLedger.
- **Non-goal:** This document does not implement an artifact store, verifier, signer, keyset, Durable Object migration, or runtime binding.

## 1. Problem statement and current verified boundary

The current Executor Gateway accepts bounded JSON and authenticates a worker. It binds Executor requests to Tenant / Project / Task scope and uses Ledger-owned leases and worker assertions. It deliberately does not treat a worker-provided `resultDigest` or `artifactRefs` as proof that artifact bytes exist or are correct.

At the inspected parent source:

- `platform-executor-gateway.js` returns `ARTIFACT_VERIFICATION_UNAVAILABLE` for an attempted `VERIFYING` transition before calling Ledger.
- `orchestrator-ledger.js` independently rejects `VERIFYING` with `ARTIFACT_VERIFICATION_UNAVAILABLE`; its comment states that no Ledger-owned Artifact Verifier receipt store or verifier API is available.
- Gateway tests assert that a caller-provided digest, a reference, or empty evidence cannot bypass this gate.
- No artifact authority, immutable object read-back, independent verifier attestation, or live deployed artifact/verifier chain is established by these source checks.

**Safety invariant:** a worker assertion proves only the authenticated worker operation and scope represented by that assertion. It does not prove artifact existence, byte integrity, provenance, policy compliance, or independent verification.

Until the complete contract below is implemented and verified, `VERIFYING` MUST remain fail-closed. A digest supplied by the Executor MUST NOT be promoted to a verifier receipt.

## 2. Authority and ownership boundaries

| Responsibility | Authoritative owner | Explicitly not authoritative |
|---|---|---|
| Produce result bytes | Executor workload | Ledger |
| Persist immutable artifact bytes and object version | Artifact Storage Authority (not yet selected/implemented) | Executor request body, Gateway memory, mutable URL |
| Create canonical Artifact Manifest | Artifact Authority (not yet selected/implemented) | Executor-supplied manifest JSON |
| Read back stored bytes and compute digest | Independent Verifier (not yet implemented) | Producer's local digest |
| Issue signed Verification Receipt | Independent Verifier identity/key domain | Executor worker key, Scheduler key, TenantDirectory key |
| Accept receipt and authorize state transition | OrchestratorLedger | Gateway-only validation, caller-supplied state |
| Record audit linkage | Ledger-owned append-only evidence and existing audit chain, subject to schema design | Unlinked log line or external mutable metadata |

The Artifact Authority and Independent Verifier are separate trust roles. The verifier MUST obtain bytes by resolving the manifest's immutable storage version, not by trusting bytes or a digest echoed by the Executor. The verifier MUST NOT have authority to mutate Task state or issue Task Admission grants.

The Ledger remains the sole authority for Task state and Lease fencing. The Gateway remains a narrow authenticated adapter. No cross-context direct table writes are permitted.

## 3. Canonical Artifact Manifest v1

The manifest is a canonical, immutable statement of one stored artifact. The Artifact Authority constructs it only after storage has acknowledged a versioned immutable object and the Authority has independently read back the stored object's metadata.

Required logical fields:

| Field | Type / constraint | Purpose |
|---|---|---|
| `schemaVersion` | literal `1` | Contract version |
| `artifactId` | opaque bounded identifier | Stable artifact identity; not a storage credential |
| `tenantId`, `projectId`, `taskId` | bounded identifiers | Mandatory security scope |
| `executionId` | bounded identifier | Distinguishes retries/runs for one Task |
| `leaseGeneration` | positive safe integer | Fences stale or superseded execution |
| `producerPrincipalId` | authenticated principal reference | Provenance attribution |
| `producerWorkloadId` | bounded workload identity | Executor attribution |
| `artifactType` | allowlisted bounded string | Semantic classification |
| `mediaType` | normalized media type | Content interpretation |
| `byteLength` | positive safe integer | Exact stored byte count |
| `digestAlgorithm` | literal `sha-256` for v1 | Digest algorithm |
| `contentDigest` | lowercase 64-hex digest | Digest of exact stored bytes |
| `storageAuthorityId` | configured authority identifier | Selects trusted storage adapter |
| `objectVersion` | immutable provider version/generation | Prevents mutable-key substitution |
| `createdAt` | UTC epoch milliseconds | Authority creation time |
| `retentionClass` | allowlisted policy identifier | Retention and deletion policy |
| `manifestDigest` | SHA-256 of canonical manifest excluding this field | Stable manifest commitment |

Rules:

1. Canonical serialization MUST be deterministic, UTF-8, duplicate-key rejecting, and versioned. The digest MUST be computed over the exact canonical byte representation.
2. Storage locator details MUST be resolved server-side from `artifactId` + `storageAuthorityId` + `objectVersion`. Do not expose signed URLs, credentials, bucket secrets, or mutable provider paths as authority.
3. An object key alone is insufficient. The storage adapter MUST provide immutable version/generation semantics or an equivalent conditional-write/read-back guarantee.
4. The Authority MUST read back the exact stored version, calculate SHA-256 over the returned bytes, and compare the result and byte length before issuing the manifest.
5. The same `artifactId` MUST NOT be rebound to different bytes, scope, execution, or object version. A conflicting retry is a hard integrity conflict, not an overwrite.
6. A manifest is append-only. Corrections create a new artifact identity and an explicit supersession relation; they do not edit the original manifest.
7. Secret material and bearer credentials MUST never appear in the manifest.

## 4. Independent Verification Receipt v1

A Verification Receipt is a signed statement by the independent verifier after it has resolved and read back the exact immutable object version referenced by the manifest.

Required logical claims:

| Claim | Constraint |
|---|---|
| `schemaVersion` | literal `1` |
| `receiptId` | unique bounded identifier |
| `issuer` / `verifierId` | registered verifier identity |
| `keyId` | verifier public-key identifier |
| `audience` | literal logical audience `orchestrator-ledger` |
| `tenantId`, `projectId`, `taskId` | exact manifest scope |
| `executionId`, `leaseGeneration` | exact manifest execution fence |
| `artifactId` | exact manifest identity |
| `manifestDigest` | exact manifest commitment |
| `observedContentDigest` | digest recomputed from fetched bytes |
| `observedByteLength` | byte count recomputed from fetched bytes |
| `policyId`, `policyVersion` | immutable verifier policy identity |
| `result` | `VERIFIED`, `REJECTED`, or `INDETERMINATE` |
| `challengeNonce` | unpredictable one-time challenge bound to request |
| `issuedAt`, `expiresAt` | bounded validity interval |
| `jti` | unique anti-replay token identifier |
| `signatureAlgorithm`, `signature` | approved asymmetric signature and signature bytes |

Verification requirements:

- The verifier resolves the manifest from the Artifact Authority using its trusted API; it does not accept a manifest as an untrusted source document from the Executor.
- It fetches the exact immutable object version and recomputes the digest and byte length from the bytes actually returned.
- It compares every scope and execution-fence field across the Task context, manifest, and verifier challenge.
- Any missing object, mutable object version, scope mismatch, digest mismatch, byte-length mismatch, revoked key, invalid signature, unsupported policy, stale lease generation, expired receipt, or replay MUST NOT produce `VERIFIED`.
- `INDETERMINATE` is not success and cannot advance Task state.
- The verifier key domain MUST be independent from Executor worker, Scheduler, TenantDirectory, and Platform Admission signer key domains.
- The Ledger MUST validate issuer, audience, algorithm allowlist, key status, signature, time bounds, nonce, `jti`, policy version, scope, manifest digest, and lease generation. Unknown key state is rejection, not fallback.
- The Ledger MUST atomically consume the receipt's replay identifier and persist the accepted receipt linkage in the same transaction that authorizes the state transition. A replay or conflicting receipt MUST leave Task and Lease state unchanged.
- Key rotation requires explicit active / drain-only / revoked states and monotonic keyset versioning. Revoked keys cannot validate new receipts; old receipts are not silently reinterpreted under a new key.

## 5. Ledger acceptance contract

The intended sequence is:

1. Executor produces bytes under a live Lease generation.
2. Executor uploads bytes to the Artifact Authority.
3. Artifact Authority commits immutable object version, reads it back, and emits canonical Manifest.
4. Independent Verifier obtains a one-time challenge from the trusted control boundary, fetches the exact manifest/object version, recomputes bytes, and signs a Verification Receipt.
5. Gateway submits only the receipt reference/token and expected Task version/state; it does not mint or rewrite the receipt.
6. Ledger independently verifies the receipt and its linkage to the current Task, Tenant, Project, execution ID, and Lease generation.
7. Ledger atomically consumes the receipt `jti`, appends the receipt-to-Task evidence link, and transitions `RUNNING → VERIFYING`.
8. A separate review authority may then decide the completion handoff. Artifact verification alone MUST NOT imply approval or `COMPLETED`.

The Ledger acceptance operation MUST be a dedicated operation or an explicitly guarded transition path. It MUST NOT accept a generic `evidence.resultDigest` as a substitute for the signed receipt. It MUST reject stale Task versions, stale Lease generations, duplicate receipt IDs, duplicate JTIs, cross-Tenant or cross-Project substitutions, and receipt/manifest mismatches.

**Atomicity boundary:** object storage, verifier execution, and Ledger persistence are separate systems. Do not claim a distributed ACID transaction. Use durable operation IDs, idempotent writes, immutable records, read-after-write verification, and explicit reconciliation states. An uncertain cross-system result is `UNKNOWN` until reconciled; it is not automatically success or failure.

## 6. Required adversarial acceptance matrix

The implementation is not eligible to remove the current fail-closed guard until all applicable cases have executable tests against the actual adapters and Ledger transaction.

| Case | Expected outcome |
|---|---|
| Correct bytes, immutable version, exact scope, valid verifier signature | Receipt may be accepted once |
| Mutated bytes after upload | Storage immutability prevents mutation or verifier detects digest mismatch |
| Manifest digest differs from stored manifest | Reject |
| Object version omitted or mutable-only storage adapter | Reject / capability unavailable |
| Cross-Tenant manifest substitution | Reject; no Task or Lease mutation |
| Cross-Project or cross-Task substitution | Reject; no Task or Lease mutation |
| Wrong execution ID or Lease generation | Reject as stale |
| Worker submits only `resultDigest` | Reject with `ARTIFACT_VERIFICATION_UNAVAILABLE` until receipt path exists |
| Worker submits fabricated `artifactRefs` | Reject |
| Missing artifact / storage timeout | `INDETERMINATE`; no state advancement |
| Verifier signature invalid or algorithm downgraded | Reject |
| Verifier key revoked or unknown | Reject |
| Receipt expired / challenge nonce mismatch | Reject |
| Receipt JTI replayed | Reject; first accepted linkage remains immutable |
| Duplicate artifact ID with different manifest | Integrity conflict |
| Concurrent duplicate receipt submission | Exactly one Ledger acceptance; other request is idempotent replay or conflict |
| Task version changed after verification | Reject stale transition; require fresh challenge/receipt as policy dictates |
| Lease expired or generation advanced after verification | Reject stale transition |
| Verifier returns `REJECTED` | Record rejection evidence; do not enter `VERIFYING` |
| Verifier returns `INDETERMINATE` | Preserve non-success state and reconcile |
| Ledger commit response is lost | Read-after-write reconciliation by operation ID; never mint a second logical acceptance |

Tests MUST also prove that rejected submissions do not mutate Task JSON, Task version, Lease owner/generation, completion-review rows, or unrelated Tenant data.

## 7. Data retention, audit, and privacy

- Artifact bytes, manifests, verification receipts, and Ledger evidence links have separate retention policies.
- Deletion/expiry of artifact bytes MUST NOT silently delete the audit manifest or accepted verification receipt. Retention and legal-hold policy must be explicit.
- Audit records should retain identifiers, digests, policy versions, key IDs, outcomes, and timestamps, not raw credentials or unnecessary artifact contents.
- Cross-Tenant reads must be denied at the storage adapter and verifier boundary, not only filtered in UI or Gateway.
- Backup/restore and export must preserve immutable object versions and receipt verification capability. A restored Ledger without its referenced evidence is not healthy.
- Artifact encryption and key custody are deployment decisions requiring a separately approved threat model; this contract does not select a KMS or storage provider.

## 8. Open decisions — do not infer

The following decisions remain unresolved and MUST NOT be guessed during implementation:

1. Artifact storage provider and immutable-version capability.
2. Artifact Authority deployment boundary and durable manifest store.
3. Independent Verifier runtime and its isolation from Executor workloads.
4. Verifier asymmetric algorithm, key custody, rotation, revocation, and recovery mechanism.
5. Backend principal model: shared service principal with strict Tenant/Project authorization versus independent user/workload identity federation. No OIDC choice is made here.
6. Receipt challenge issuance and trust path into Ledger.
7. Retention, encryption, residency, and cost policy.
8. Whether manifests/receipts are stored in the Ledger Durable Object, a dedicated Artifact Authority, or both as immutable records plus references.

No implementation may turn these open questions into hidden defaults.

## 9. Rollout and fail-closed release gates

Phase A — contract only:
- Review this contract against current Ledger, Gateway, TenantDirectory, and Platform Admission boundaries.
- Keep `VERIFYING` rejected.
- No schema migration, key material, Cloudflare binding, storage bucket, or deployment change.

Phase B — isolated implementation:
- Implement Artifact Authority and storage adapter on an isolated branch.
- Add immutable manifest persistence and read-back tests.
- Implement independent verifier and signed receipt validation with test keys only.
- Add Ledger receipt-consumption transaction and migration with rollback/recovery analysis.
- Add cross-Tenant, replay, stale-lease, tamper, concurrency, and unknown-outcome tests.

Phase C — integration proof:
- Prove exact source HEAD, CI, migration compatibility, keyset lifecycle, and artifact/receipt read-after-write.
- Prove staging runtime with non-production test data and explicit binding inventory.
- Reconcile uncertain outcomes and demonstrate that Task/Lease remain unchanged on every rejected path.

Phase D — release consideration:
- Only after Phases A-C are evidenced may the fail-closed guard be considered for replacement.
- Production authorization remains a separate explicit decision; this PR grants none.

## 10. Current disposition

**Design status: PROPOSED. Implementation status: NOT IMPLEMENTED. Runtime status: UNKNOWN.**

The parent Executor integration remains an OPEN Draft and is not modified by this contract PR. This document is a separate child proposal so the already-tested Gateway source snapshot remains stable. No merge, deployment, Main/Production change, secret change, or Durable Object migration is authorized.
