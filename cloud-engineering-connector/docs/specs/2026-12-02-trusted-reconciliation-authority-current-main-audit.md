# Trusted Reconciliation Authority: Current-Main Hostile Audit

**Audit date:** 2026-12-02  
**Repository:** mohammadrezayaghoobi123-dev/Chat-gpt  
**Inspected main commit:** 7c346e373bb1bf47def3b0763c90ade8577507aa  
**Decision:** Existing Ledger evidence-consumption path is partially implemented. Independent authority, issuer/key separation, evidence provenance, production configuration, and deployed recovery are not established.  
**Production authorization:** None. No Worker deployment, secret/binding change, schema migration, or production lease mutation was performed.

## 1. Executive conclusion

The current Orchestrator Ledger is more advanced than the original 2026-11-26 design note stated. The current source contains a signed reconciliation-evidence verifier and a positive claimTask branch that can reassign an expired lease when valid evidence matches the task and prior lease generation. The ledger checks and consumes the evidence ID in its synchronous SQLite transaction, increments the lease generation, writes the new lease owner/deadline, and refreshes the claim-candidate index.

This establishes that a consumer-side recovery mechanism exists in source. It does not establish that a separately governed Trusted Reconciliation Authority exists, that its signing key is isolated from the Worker, that production keys/issuer allowlists are configured, or that a public/runtime caller is wired to invoke the path. Before this audit, the checked-in tests covered reconciliation-evidence pruning by tenant/project scope, but did not exercise a successful signed recovery or a replay of a consumed evidence ID.

The new focused regression suite in this PR exercises the existing consumer path with test-only HMAC signing. It is not a production issuer and does not prove that the claimed evidence is factually true.

## 2. Exact source evidence inspected

| Component | Current-main evidence | Observed behavior |
|---|---|---|
| Ledger | cloud-engineering-connector/orchestrator-ledger.js, blob 922851c94b6d024801aa1c2c6e4d2acea8311e28 | claimTask verifies an optional evidence envelope before the synchronous commit transaction. |
| Verifier | cloud-engineering-connector/orchestrator-reconciliation-evidence.js, blob ba1a855de2f5a431213c80f1be486e8a6e671160 | Exact field allowlist, issuer allowlist, KID lookup, canonical HMAC-SHA256 validation, task/prior-generation binding, 5-minute maximum lifetime, 30-second future-issued tolerance. |
| Worker identity | cloud-engineering-connector/orchestrator-worker-identity.js | Agent assertions are separately bound to subject, operation, tenant, project, task, and a one-minute lifetime. |
| Worker routes | cloud-engineering-connector/worker.js, blob 8911b4fc7df279ecbea7689506e0f814b2414dff | The inspected HTTP/MCP Worker file contains no claimTask, reconciliationEvidence, or ORCHESTRATOR_LEDGER invocation. No public recovery route was found in that file. |
| Runtime config | cloud-engineering-connector/wrangler.toml, blob 6c81ef6761497f6e8889a1ed8aa715b70922a949 | The Durable Object binding exists. The two reconciliation evidence key/issuer variables are not declared in the tracked TOML. Cloud-host secret/variable configuration is not visible from this repository inspection. |
| Existing test | cloud-engineering-connector/cloudflare-test/orchestrator-ledger-reconciliation-prune-scope.test.js | Verifies pruning is confined to the requesting tenant/project. It does not verify a valid signed recovery. |

## 3. Implemented behavior in the Ledger

The current claimTask path:

1. Requires tenant/project scope and a valid short-lived Agent assertion for claimTask.
2. Advances the worker-scoped monotonic Ledger clock.
3. If caller-supplied reconciliation evidence is present, verifies it using LEDGER_RECONCILIATION_EVIDENCE_KEYS and LEDGER_RECONCILIATION_EVIDENCE_ISSUERS.
4. Hashes the complete evidence envelope for a consumed-evidence record.
5. Enters transactionSync, rechecks the Ledger clock, and prunes only expired consumed-evidence rows within the requesting tenant/project scope.
6. Finds the task and its assigned executor, checks the existing lease owner, lease expiry, and prior generation.
7. Rejects a missing, invalid, wrong-task, or wrong-generation evidence envelope with RECONCILIATION_REQUIRED.
8. Rejects an already-consumed evidenceId.
9. Consumes the Agent assertion and inserts the evidence ID/hash/issuer/task/generation/timestamps/tenant/project record in the same transaction.
10. Updates the lease with a conditional old-generation predicate, advances the generation, and synchronizes the claim-candidate index.

The code's state transition is transactionally grouped. The HMAC verification is asynchronous and occurs before transactionSync; the current code then checks the authoritative task/lease/generation and evidence-ID consumption inside the transaction. This is the correct broad separation of asynchronous cryptography from synchronous state mutation, but it does not resolve the trust-model gaps below.

## 4. Hostile findings and unresolved blockers

### H1 — Symmetric HMAC does not establish independent authority by itself

The Ledger verifier holds the HMAC secret through LEDGER_RECONCILIATION_EVIDENCE_KEYS. A component that can read that same secret can mint evidence indistinguishable from the claimed issuer. HMAC is appropriate only if the key-custody model explicitly accepts the Ledger/issuer shared-secret trust boundary. It is not equivalent to a verifier-only public-key trust model.

**Required design decision:** use an asymmetric signature with public verification material in the Ledger and private signing material held only by the independently governed issuer, or explicitly document and accept the shared-secret compromise domain before deployment.

### H2 — Key ID is not bound to an issuer identity

The verifier resolves kid against a key-set object and independently checks the issuer string against an allowlist. It does not require a fixed kid-to-issuer mapping. Therefore, where multiple keys and multiple allowed issuer names are configured, a holder of any configured key can sign a claim naming any issuer in the allowlist.

**Required repair:** configure an explicit issuer-to-key binding (and role/policy) and reject any mismatch. Key rotation must preserve issuer scope and must not broaden authority implicitly.

### H3 — Evidence is a signed assertion, not a verifiable evidence package

The signed payload currently contains only version, task ID, prior generation, evidence ID, issuer, issue time, and expiry. It has no audience, operation, tenant/project binding, policy version, immutable evidence reference, evidence digest, evidence-source identity, source-independence statement, counter-evidence, or decision rationale. A valid HMAC only proves possession of a configured secret and integrity of those claims; it does not prove that a worker is dead or that independent evidence supports the claim.

**Required repair:** specify a versioned evidence envelope with explicit audience and operation, scope, prior-owner/generation, policy version, canonical evidence digest/reference, provenance, source independence, expiry, and decision reason. The Ledger must reject unknown fields and validate every security-relevant binding.

### H4 — Issuer implementation and configuration are not established

No signer or issuer implementation was found in the inspected Worker source or tracked file references. The Worker file inspected does not route an external request to claimTask, and the repository TOML does not declare the evidence-key or issuer-allowlist settings. Secrets/variables may exist in the Cloudflare dashboard, which this repository audit cannot inspect.

**Status:** signer implementation = NOT FOUND IN INSPECTED REPOSITORY PATHS; runtime wiring = NOT FOUND IN inspected worker.js; deployed key/issuer configuration = UNKNOWN. Do not equate an exported Ledger method with an operational recovery service.

### H5 — No current positive-path or cryptographic rejection regression suite existed

The existing matching test only seeded consumed evidence rows and tested tenant/project-bounded pruning. It did not create an HMAC-signed envelope, recover an expired lease, prove evidence ID one-time consumption, reject a forged MAC, reject an unapproved issuer, reject expired evidence, or check a stale generation after reassignment.

This PR adds those focused tests against the actual Durable Object method. The signer helper lives only in the test file and is not production code.

### H6 — Configuration validation helper is not proven to be a startup gate

The verifier module exports validateReconciliationEvidenceConfig, but the inspected runtime path does not call it before accepting requests or starting the Worker. Missing or malformed values do cause evidence verification to fail closed, but readiness/status behavior for an intended production configuration is not established.

**Required repair:** define an explicit readiness contract and run validated configuration checks at a deterministic initialization boundary. Missing issuer/key configuration must be reported as disabled/unknown, not as evidence that the TRA is ready.

### H7 — No liveness or external side-effect fencing proof

The lease generation is advanced within the Ledger, and the focused test verifies stale-generation renewal rejection. This does not prove that every external side effect (tool call, GitHub action, shell/desktop action, or downstream service) checks the current generation or has its own idempotency/fencing token. Nor does lease expiry prove a worker is physically dead.

**Required repair:** inventory every side-effect boundary, bind generation/fencing into those calls, and demonstrate that stale generations cannot commit externally observable effects.

## 5. Added current-main regression coverage

The new test file cloudflare-test/orchestrator-ledger-reconciliation-evidence.test.js uses a test-only signer and the real Durable Object Ledger method. It covers:

- A valid signed evidence envelope for one task and prior generation can reassign an expired lease and increment generation exactly once.
- The consumed evidence row records the evidence hash, issuer, task, prior generation, expiry/consumption timestamps, tenant, and project.
- A stale prior-generation renewal is rejected after reassignment.
- Reusing the same evidenceId with a newly signed envelope and the next prior generation is rejected; the lease generation and row remain unchanged.
- Unapproved issuer, altered signed generation, tampered MAC, and expired evidence are rejected without changing the existing lease or inserting a consumed-evidence row.

The test signer deliberately shares the verifier's test secret; this is only an integration seam to test the current HMAC consumer. It does not simulate independent key custody and must not be interpreted as positive proof of a real TRA.

## 6. Required architecture before Production activation

Preserve the selected A+B+C separation:

- **A — Independent Trusted Reconciliation Authority:** independently evaluates source evidence, counter-evidence, source independence, and policy; signs a narrowly scoped authorization with private key custody outside the Worker/Ledger.
- **C — Reconciliation Coordinator:** gathers bounded evidence, coordinates retries, records request state, and resolves ambiguous outcomes. It has no lease-write authority and cannot self-issue authority.
- **B — Ledger:** verifies a public-key signature, issuer/key/policy mapping, task/scope/owner/generation/operation/audience binding, expiry, revocation epoch, and one-time request ID, then performs one atomic fenced update. The Ledger remains the sole lease-state writer.

The positive path remains disabled unless all three components, key custody, evidence provenance, one-time semantics, external fencing, and audit/rollback procedures are independently verified.

## 7. Acceptance matrix

| Requirement | Status after this PR's tests |
|---|---|
| Ledger validates current HMAC envelope | TESTED by new positive/negative Durable Object cases |
| Evidence ID can be consumed only once | TESTED by re-signed replay with next generation |
| Prior generation is fenced after recovery | TESTED for lease renewal |
| Issuer/key binding | OPEN — current format does not bind KID to issuer |
| Independent issuer and private-key custody | UNKNOWN / NOT FOUND IN inspected Worker path |
| Evidence provenance, source independence, counter-evidence | OPEN — current payload lacks these fields |
| Tenant/project binding inside signed evidence | OPEN — current payload binds task ID only; Ledger separately scopes task/query |
| Production evidence-key/issuer configuration | UNKNOWN — TOML has no declaration; dashboard settings not inspected |
| Public/API route and coordinator | NOT FOUND IN inspected Worker path |
| External side-effect fencing | UNKNOWN |
| Production/staging deployment and runtime verification | NOT RUN |

## 8. Release verdict

**Existing Ledger consumer: PARTIALLY IMPLEMENTED.**  
**Cryptographic issuer trust and evidence truth: NOT ESTABLISHED.**  
**Production recovery readiness: NOT APPROVED.**  
**Production deployment or live lease recovery: NOT PERFORMED.**

No schema, production secrets, Cloudflare bindings, deployment settings, API routes, or live lease records are changed by this audit.


## Revalidation note — 2026-12-02

- Revalidated against current `main` commit `8c1320b7da434672563970b0d5cddbd8da03bf97`; the production Ledger and verifier sources are unchanged from the audited source blobs.
- The first CI attempt exposed a test-fixture defect, not a production implementation failure: the fixture included the signed protocol version (`v: 1`) as a top-level envelope field, while the verifier intentionally rejects all envelope fields outside its exact allowlist. The version belongs inside the signed canonical claims only.
- The fixture now signs `{ v: 1, ...claims }` while returning only the seven allowed envelope fields. Production verification rules and runtime behavior are unchanged.
- The initial red run is recorded as a malformed test envelope; a passing exact-head rerun is still required before this evidence can be considered provisionally supported.


## Revalidation note — canonical signature encoding

- Exact-head test run `46890947857` reproduced a real verifier edge case: changing only unused Base64URL pad bits left the decoded 32-byte HMAC unchanged, and the altered string was accepted as an alias of the original signature.
- The verifier now re-encodes the decoded bytes and requires byte-for-byte equality with the supplied unpadded Base64URL value. Non-canonical aliases fail before MAC verification.
- The test matrix distinguishes a changed MAC byte (ordinary tampering) from a non-canonical pad-bit alias. It also supplies the required Tenant/Project scope to the stale-lease fencing assertion.
- This is a narrow parsing-hardening change only. It does not add a signer, issuer, route, key, configuration, or production recovery capability.
