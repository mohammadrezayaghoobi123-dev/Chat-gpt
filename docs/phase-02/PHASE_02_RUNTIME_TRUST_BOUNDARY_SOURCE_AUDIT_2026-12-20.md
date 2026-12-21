# Phase 02 — Runtime Trust-Boundary Source Audit
**Date:** 2026-12-20  
**Audit baseline:** PR #751 HEAD `644287a417124208ec95ca5a48a20c319874f1ea`  
**Scope:** Read-only source inspection of the Registry, Orchestrator Ledger, TenantDirectory, and the linked Backend fork. This document records source facts; it does not claim a live deployment or Production state.

## 1. Executive result

The current implementation is correctly fail-closed at the Registry terminalization boundary, but the end-to-end terminal proof protocol is not implemented. The current source has useful admission, reservation, lease-fencing, completion-review, and outbox primitives. Those primitives are not equivalent to an independently issued Terminal Attestation, a durable signed Ledger Terminal Receipt, or a separately signed Directory Terminal ACK.

**Decision:** retain the Registry Scope Lock. Do not add a success path by treating Task state, completion-review evidence, reservation proof, or legacy Directory outbox flags as terminal proof.

## 2. Exact source findings

| Component | Exact source | Observed behavior | Classification |
|---|---|---|---|
| Ledger terminal read | `cloud-engineering-connector/orchestrator-ledger.js:3058-3314` | `getTerminalTaskReceipt` reads current Task and Admission rows; for COMPLETED it validates persisted Completion Review material; then constructs a `receiptVersion: 2` payload in memory and returns `sha256Canonical(payload)`. This method does not persist a dedicated immutable terminal-receipt row, append a terminalization event, or issue a terminal-receipt signature. | IMPLEMENTED_SOURCE for read/consistency checks; DESIGN_ONLY for signed immutable terminal receipt |
| Ledger worker transition | `cloud-engineering-connector/orchestrator-ledger.js:4435-4462` | Registry-bound terminal transitions return `REGISTRY_TERMINALIZATION_NOT_READY`. The ordinary worker path also returns `ARTIFACT_VERIFICATION_UNAVAILABLE` for VERIFYING because no Ledger-owned Artifact Verifier receipt store/API is available. | IMPLEMENTED_SOURCE fail-closed guards |
| Ledger completion-review transition | `cloud-engineering-connector/orchestrator-ledger.js:3893-3904` | A completion-review vote is explicitly not treated as the independent Terminal Attestation. For a Registry-bound Task whose review would make it terminal, the code consumes the one-time reviewer JTI but returns `REGISTRY_TERMINALIZATION_NOT_READY` before persisting the Task/review transition. | IMPLEMENTED_SOURCE fail-closed guard |
| Directory acceptance receipt | `cloud-engineering-connector/identity/tenant-directory.js:3395-3505` | `getRegistryOperationReceipt` validates the acceptance root, revision-1 accepted event, audit event, active Scope Lock, and outbox row. Its response hardcodes `terminal: false` and `sourceLedgerReceiptDigest: null`. It does not emit a Terminal ACK. | IMPLEMENTED_SOURCE for acceptance proof; UNKNOWN/DESIGN_ONLY for terminal ACK |
| Registry resolution | `cloud-engineering-connector/tenant-registry.js:1618-1911` | Reads the Ledger terminal projection and Directory operation receipt, checks scope and reservation provenance, then returns `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED`. The Scope Lock is not released and no resolution receipt is created by this fail-closed branch. | IMPLEMENTED_SOURCE fail-closed boundary; terminal success path unavailable |
| Directory signer | `cloud-engineering-connector/platform-admission-directory-signer/worker.js:845-887`; `cloud-engineering-connector/wrangler.toml:24-42,75-99` | Its exposed routes are `/internal/v1/prepare-registry-admission`, `/internal/v1/reserve-registry-admission`, `/internal/v1/authorize-registry`, and `/internal/v1/authorize`. The inspected Wrangler bindings expose Ledger, Directory, Admission Signer, and Scheduler relationships, but no separate Evidence Verifier service binding. Inspection did not establish a distinct read-only Evidence Verifier or Terminal ACK issuer boundary. | IMPLEMENTED_SOURCE for admission signing; not evidence of terminal verifier |
| Reviewer identity | `cloud-engineering-connector/orchestrator-reviewer-identity.js`; `cloud-engineering-connector/orchestrator-ledger.js:3893-3904` | Existing Ed25519 reviewer assertions are operation/purpose-specific completion-review credentials. The Ledger correctly refuses to let that vote alone terminalize a Registry-bound Task. They do not establish the proposed general Terminal Attestation issuer or an independently deployed verifier. | IMPLEMENTED_SOURCE for completion review and fail-closed guard; not terminal attestation |

## 3. Backend repository boundary

The inspected linked Backend fork commit is `mohammadrezayaghoobi123-dev/The-Brain@86c3a9972fad1c44e30964ebff1ecfebbba34c9`. Its inspected tree contains the HTTP service, database, Service Principal, and contract tests, but no Ledger terminal receipt producer, TenantDirectory terminal ACK consumer, Artifact Verifier, or Registry terminalization protocol implementation was identified in that commit.

This is a repository/commit-scoped observation, not a claim about every other repository, deployed Worker, or account.

## 4. Missing implementation obligations

The following are distinct missing proof obligations; they must not be collapsed into one boolean or one key:

1. **Independent Evidence Verifier:** separate execution/security boundary, read-only access to evidence sources, no Task/Directory/Registry mutation authority, source lineage and trust-domain validation, and a typed `SUPPORTED / REJECTED / DISPUTED / UNKNOWN` decision.
2. **Terminal Attestation:** strict versioned claims binding tenant/project/task/admission, attempt, lease generation, Registry claim generation, linkage digest, evidence bundle, admission-time policy digest, effect disposition, issuer, key ID, expiry, JTI, and signature.
3. **Ledger Terminal Receipt:** dedicated terminal-receipt signing purpose/key; durable immutable receipt and append-only event; atomic Task terminal transition + receipt + event + Directory outbox + lease-fence invalidation in one Ledger transaction.
4. **Directory Terminal ACK:** independent Directory terminal-ACK issuer/key purpose; signature verification of the exact Ledger receipt and attestation; exact acceptance/reservation/claim-generation binding; durable inbox deduplication + immutable ACK + event + delivery outbox in one Directory transaction.
5. **Registry resolution:** verify both source receipts and their digest linkage; recheck immutable acceptance root and current Scope Lock owner; append immutable resolution event/receipt and release only the matching active coordination lock in one Registry transaction.
6. **Ledger confirmation:** verify and durably record the exact Registry Resolution Receipt before reporting Registry completion.
7. **Recovery and replay:** deterministic idempotency, durable replay/inbox state, conflict quarantine, fencing, and tested crash/retry behavior across each independent local transaction.
8. **Artifact/effect evidence:** a separately verified artifact/effect-disposition contract. A worker-supplied digest, timeout, exit code, retry exhaustion, or missing artifact is not proof of no effect.

## 5. Key and service-boundary safety

- Do not reuse Platform Admission, Directory admission-reservation, Scheduler, Worker, Completion Reviewer, or Registry Admission/Reservation keys for a new terminal protocol.
- Do not infer that the existing Platform Admission Signer is an acceptable verifier merely because it already signs admission receipts. Its actual deployment isolation, service bindings, read-only permissions, source access, and dedicated key purpose must first be proven.
- The Directory terminal ACK issuer and Ledger terminal receipt issuer are separate authorities and must have separate key purposes and verification policies.
- No key material, secrets, environment variables, live bindings, or deployment configuration were changed by this audit.

## 6. Safe next implementation gate

Before runtime code is written, complete a source-backed service-boundary decision for the verifier and the two terminal receipt issuers. The decision must identify the actual deployed Worker/process boundary, exact bindings, read/write permissions, dedicated key purposes, key custody/rotation/revocation policy, and durable storage ownership. If the existing signer cannot meet verifier isolation without gaining mutation authority, stop and present the smallest service-boundary alternative; do not silently expand its authority.

Then implement one atomic vertical slice at a time:
1. Verifier contract and adversarial tests;
2. Ledger receipt persistence/signature and atomic outbox;
3. Directory receipt verification/ACK inbox and outbox;
4. Registry verification/resolution/guarded lock release;
5. Ledger confirmation and crash/replay integration tests.

Each slice remains fail-closed until its predecessor's exact signed contract and tests are present. No synthetic `terminal: true` fixture may be treated as evidence of a real Directory ACK.

## 7. Verification and non-actions

- This is a documentation-only audit; no runtime source or tests were changed.
- PR #751 remains Draft/open/unmerged.
- No rebase, force-push, merge, deploy, staging mutation, Production/Main mutation, live migration, secret/key change, or Actor Write was performed.
- CI status must be refreshed against the new documentation commit before reporting it as verified.


## 8. Atomicity inventory — exact local transaction boundaries

A second source pass examined the actual SQL schema and write transaction, not only the API responses.

### 8.1 TenantDirectory acceptance is an implemented atomic local transaction

- Schema v13 creates separate durable rows for operation root, permit attempt, delivery outbox, append-only event, consumed permit JTI, and active Scope Lock: `cloud-engineering-connector/identity/tenant-directory.js:1896-1998`.
- `acceptRegistryOperation` verifies the permit and named Durable Object tenant before entering `storage.transactionSync`: lines 2121-2139.
- Inside that single transaction, it validates idempotent replay state, refuses a conflicting active scope, then writes the audit event, operation root, attempt, consumed JTI, outbox row, revision-1 accepted event, and Scope Lock: lines 2287-2419.
- The method subsequently reads back persisted rows before returning: lines 2421 onward.
- This is strong evidence for **atomic Directory acceptance**, not terminalization. The schema comments explicitly state that acceptance does not run outbox delivery or Ledger side effects and that scope remains held pending a later authenticated terminal receipt protocol.

### 8.2 TenantDirectory has no terminal receipt storage in the inspected schema

The inspected v13/v14 Registry schema includes operation root, attempts, outbox, events, permit JTI replay protection, scope lock, and later claim identity/event records. It does not define a distinct immutable `ledger_terminal_receipts`, `directory_terminal_acks`, or Terminal ACK inbox table in the inspected source. The existing operation event append-only/sequence guards protect the acceptance/event history; they do not establish an independently signed terminal ACK.

### 8.3 Ledger has durable review and generic outbox primitives, not the terminal receipt transaction

- `orchestrator_outbox_events` and `orchestrator_outbox_receipts` are generic event-delivery tables: `cloud-engineering-connector/orchestrator-ledger.js:694-733`. They are not a dedicated terminal-receipt store.
- `orchestrator_completion_review_receipts` is a distinct immutable table with update/delete/replace guards and uniqueness over review request + lease generation: lines 1612-1665. Its schema binds reviewer JTI, reviewer key ID, report digest, commit SHA, evidence digest, policy version, and task state transition.
- The completion-review transaction writes its receipt/outbox only after the Registry-terminalization fail-closed check: lines 3893-3904 and 3907 onward. Thus the review receipt is not a terminal Task receipt.
- `getTerminalTaskReceipt` constructs a projection/digest from current Task/Admission/Completion Review state (lines 3058-3314); no dedicated terminal receipt table, terminal receipt signature, or atomic terminal Task + receipt + terminal event + Directory outbox transaction was found in the inspected Ledger source.

### 8.4 Atomicity conclusion

| Boundary | Local atomic persistence | Cross-service proof | Release effect |
|---|---|---|---|
| Directory acceptance | **Implemented** — operation + attempt + JTI + outbox + event + scope lock + audit in one DO transaction | Not a terminal proof | Scope lock acquired |
| Ledger completion review | **Implemented** — review receipt and related review state/outbox in Ledger transaction; Registry-bound terminal transition is refused | Does not establish independent terminal attestation | No Registry release |
| Ledger terminal receipt | **Not implemented** as a dedicated immutable signed receipt transaction | Not available | No release |
| Directory terminal ACK | **Not implemented** as a separate signed ACK + inbox/outbox transaction | Not available | No release |
| Registry terminal resolution | Fail-closed guard exists; successful resolution transaction is unreachable/unimplemented | Not available | Scope lock retained |
| Ledger confirmation of Registry resolution | Not established by inspected source | Not available | No terminal confirmation |

**Engineering decision:** do not retrofit terminal ACK state into the existing acceptance event or mutate the immutable acceptance root. Add new versioned, separately guarded terminal-receipt/ACK records and explicit transaction boundaries only after the issuer/verifier trust model is approved. Preserve the existing acceptance history and scope-lock semantics.



## 9. Deployment topology finding — Registry binding is staging-only in this config

The inspected `cloud-engineering-connector/wrangler.toml` at the audit baseline defines `ORCHESTRATOR_LEDGER` and `TENANT_DIRECTORY` Durable Object bindings in the default Worker environment (lines 21-33), but the `TENANT_REGISTRY` Durable Object binding appears only under `[env.staging.durable_objects.bindings]` (lines 68-80). The same staging block exports the `TenantRegistry` SQLite Durable Object class; the default environment export list contains only KnowledgeStore, OrchestratorLedger, and TenantDirectory.

The Admission Signer configuration also binds the staging TenantRegistry only in its staging environment, while its default environment is bound to the default TenantDirectory Worker.

**Classification:** source-confirmed configuration asymmetry. This is not proof of the deployed Cloudflare account's current state, nor proof that production should enable Registry. It means the inspected Wrangler configuration does not establish a default-environment Registry namespace. Treat Registry runtime availability as staging-scoped until deployment/account evidence proves otherwise.

**Safety decision:** do not add a default/Production Registry binding as part of this repair. First establish intended environment ownership, migration compatibility, namespace identity, and a staging-only rollout/rollback plan. No configuration or deployment was changed by this audit.


## 10. Test-fixture interpretation — synthetic terminal flags are rejection fixtures

The Registry test helper `prepareDirectoryTerminalResolution` installs a synthetic Directory projection with `terminal: true`, `operationState: COMPLETED`, and `outboxState: ACKNOWLEDGED` (`cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js:261-300`). The important tests then assert that the Registry still returns `DIRECTORY_TERMINAL_ACK_UNIMPLEMENTED`, creates no resolution receipt, and retains the Scope Lock (lines 739-791 and 1090-1133). The `resolved: true` value at line 678 is embedded in a deliberately seeded legacy v2 result used to test corruption/replay rejection (lines 674-737); it is not a successful live-resolution assertion.

**Classification:** these fixtures demonstrate fail-closed rejection of legacy/synthetic terminal claims. They do not prove a real signed Directory ACK or a positive end-to-end resolution path. No successful terminal-release test backed by a real Directory ACK was identified in this test file.

