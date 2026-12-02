# Trusted Reconciliation Authority: Current-Main Hostile Audit

**Audit date:** 2026-12-03  
**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`  
**Inspected main commit:** `8c362b76f9ced21ce53bac3f7a9d036911afaf03`  
**Decision:** The Ledger-side Ed25519 evidence verifier and atomic evidence-consumption path are implemented and covered by Durable Object tests. An independently governed issuer, evidence provenance/truth, a runtime Coordinator/route, production key configuration, and deployed recovery are not established.  
**Production authorization:** None. No Worker deployment, secret/binding change, schema migration, or live lease mutation was performed during this audit.

## 1. Executive conclusion

The current Orchestrator Ledger has moved beyond the earlier HMAC design. Current main verifies a versioned Ed25519 reconciliation envelope with public-key-only material. Each configured key identifier (KID) is bound to exactly one issuer; the signed claims bind audience, operation, tenant, project, task, previous lease owner, prior generation, evidence identifier, issuer, issue time, and expiry.

The positive Ledger-side path is implemented: after asynchronous signature verification, the Durable Object samples its own wall clock inside the synchronous commit transaction, re-checks evidence expiry and the current lease/task state, rejects consumed evidence identifiers, consumes the Worker assertion, records the evidence hash and provenance fields available in the envelope, advances the Lease generation, and synchronizes Claim Candidate state in the same transaction.

This is evidence of a **tested Ledger consumer capability**, not an operational Trusted Reconciliation Authority (TRA). The private signing key is generated only inside the test suite. No independent signer, Coordinator, or HTTP/MCP route invoking the positive recovery path was found in the inspected Worker path. No live reconciliation key/issuer configuration was present in the Cloudflare Worker settings inventory read on 2026-12-03.

**Classification:**
- Ledger-side Ed25519 verifier and state-consumption path: **Implemented; supported by current-main Durable Object tests**.
- KID-to-issuer binding and tenant/project/task/owner/generation claim binding: **Implemented; covered by negative and positive tests**.
- Independent TRA signer and private-key custody: **Unknown / not implemented in the inspected runtime**.
- Evidence provenance, source independence, counter-evidence, and truth evaluation: **Not implemented in the current signed envelope**.
- Reconciliation Coordinator and runtime route: **Not found in the inspected Worker path**.
- Production/Staging reconciliation configuration and deployed recovery: **Not present / not verified**.
- Production readiness: **NOT APPROVED**.

## 2. Exact source evidence inspected

| Component | Current-main source | Observed behavior |
|---|---|---|
| Ledger | `cloud-engineering-connector/orchestrator-ledger.js` (`67b143bb9b13ef5b7f42376ecb3d0170bd865254`) | `claimTask` accepts optional reconciliation evidence, pre-verifies it asynchronously, then revalidates expiry, lease owner/generation, task scope, and evidence consumption inside `transactionSync`. |
| Verifier | `cloud-engineering-connector/orchestrator-reconciliation-evidence.js` (`8976dff681fe200653de04c7f30349eab28bfba5`) | Ed25519 v2 verifier; exact envelope allowlist; canonical JSON/Base64URL; KID-to-issuer binding; public-key-only configuration; 5-minute maximum evidence lifetime; 30-second future-issued tolerance. |
| Durable Object tests | `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-reconciliation-evidence.test.js` (`7a8b12944f5fc5933e46ecab23f5f6377ef94f4e`) | Positive recovery, evidence one-time use, stale-generation fencing, expiry races, issuer substitution, strict config, malformed/tampered evidence, and caller-controlled evidence fail-closed behavior. |
| Worker identity | `cloud-engineering-connector/orchestrator-worker-identity.js` (`b2ef5f2f4063b63e82d10f6abe428a5b1dd1acdc`) | Fixed scheduled principals include the scheduler and Outbox publisher/consumer/archiver. No TRA principal or reconciliation-signing operation is present in the scheduled signer policy. |
| Worker entry path | `cloud-engineering-connector/worker.js` (`8911b4fc7df279ecbea7689506e0f814b2414dff`) | No `claimTask`, `reconciliationEvidence`, or `ORCHESTRATOR_LEDGER` invocation was found in this inspected HTTP/MCP entry path. No public recovery route was found there. |
| Tracked runtime configuration | `cloud-engineering-connector/wrangler.toml` (`29017471a2589d8dfae43318df1dc39418c57d9a`) | Source TOML declares the Ledger, TenantDirectory, and KnowledgeStore Durable Object bindings for default and Staging environments, but does not declare `LEDGER_RECONCILIATION_EVIDENCE_KEYS` or `LEDGER_RECONCILIATION_EVIDENCE_ISSUERS`. |
| Live Production Worker settings | `chat-gpt111`, read-only Cloudflare settings/deployment inventory on 2026-12-03 | Active 100% version `b4667a11-aa74-49ca-8d29-2f7b62608de0`; settings inventory did not contain `ORCHESTRATOR_LEDGER`, `TENANT_DIRECTORY`, `KNOWLEDGE_STORE`, `OAUTH_KV`, or reconciliation evidence configuration. |
| Live Staging Worker settings | `chat-gpt111-staging`, read-only Cloudflare settings/deployment inventory on 2026-12-03 | Active 100% version `2a3283f0-f443-4d51-885c-e30e4ff7434a`; settings inventory contained `WRITE_CONTROL` and the rate limiter, but not the Ledger/TenantDirectory/KnowledgeStore/OAuth KV or reconciliation evidence configuration. |

The Cloudflare check inspected binding names/types and active deployment metadata only; it did not read or disclose secret values. The last reported Production deployment was 2026-11-03 and the last reported Staging deployment was 2026-11-02. Neither was changed in this audit.

## 3. Implemented Ledger and cryptographic contract

### 3.1 Public-key configuration and signed claims

`LEDGER_RECONCILIATION_EVIDENCE_KEYS` is a strict JSON map from KID to an object containing exactly `issuer` and `publicKey`. The public key is canonical unpadded Base64URL encoding of a 32-byte Ed25519 key. Legacy secret-valued/HMAC entries are rejected. The independent issuer allowlist is configured through `LEDGER_RECONCILIATION_EVIDENCE_ISSUERS`.

The verifier enforces:
- At most four configured KIDs; each KID maps to one issuer.
- The KID's configured issuer must match the signed issuer claim and be in the allowed-issuer set.
- Distinct KIDs cannot alias the same public-key material.
- Exact signed-envelope field allowlist, duplicate JSON object key rejection, canonical JSON/Base64URL, and exact 64-byte Ed25519 signatures.
- Fixed audience `orchestrator-ledger` and operation `reconcileExpiredLease`.
- Tenant, project, task, previous owner, prior Lease generation, evidence ID, issuer, issued-at, and expiry are included in the canonical signed claims.
- Evidence lifetime is at most 300,000 ms; issue-time future skew is bounded at 30,000 ms.

The Ledger holds public verification material only. This does not prove that the private key is held by an independent organization/service.

### 3.2 Atomic commit boundary

The current `claimTask` flow:
1. Requires tenant/project scope and a valid short-lived Agent assertion.
2. Asynchronously verifies the optional Ed25519 evidence outside the synchronous SQLite transaction.
3. Computes a canonical hash of the received signed evidence envelope.
4. Inside `transactionSync`, samples the Durable Object wall clock and advances the worker-specific persisted high-water clock; caller-supplied future timestamps cannot advance the commit clock.
5. Revalidates evidence expiry at commit time, so evidence that expires during asynchronous verification is rejected.
6. Re-reads the task and Lease with tenant/project scope; requires the intended executor, expired prior Lease, matching previous owner, and exact prior generation.
7. Rejects an already-consumed evidence ID.
8. Consumes the Agent assertion and inserts the consumed-evidence row (hash, issuer, task, prior generation, issue/expiry/consumption time, tenant/project) in the same transaction.
9. Advances the Lease generation through a conditional old-generation update and synchronizes the Claim Candidate projection.
10. Returns `reconciliationRequired: true` only after the transaction commits the new generation.

Rejected evidence must not consume the evidence ID or mutate the Lease. The Worker assertion and evidence record are committed with the Lease state change, not separately.

## 4. Hostile findings and unresolved blockers

### H1 — The independent issuer is not established

The verifier has a public-key-only contract, which separates signing material from the Ledger **if** deployment follows it. The checked-in test suite generates ephemeral Ed25519 private keys in-process to exercise the verifier. That test signer is not a TRA and does not prove external private-key custody, governance, rotation, revocation, compromise response, or independent approval.

**Status:** verifier-side public-key isolation contract = implemented; independent production signer/key custody = **UNKNOWN / NOT FOUND**.

### H2 — A signed assertion is not evidence that the underlying claim is true

The signed envelope includes an evidence identifier and cryptographic claim bindings, but it does not carry an immutable source reference/digest, source identity, source-independence analysis, counter-evidence, policy version, or falsifiable decision rationale. The Ledger's persisted `evidence_hash` is a hash of the signed envelope; it is not proof of the truth or provenance of the underlying evidence.

A valid Ed25519 signature proves possession of a configured private key and integrity of the signed claims. It does not prove that a worker is dead, permanently unavailable, or unable to produce external side effects.

**Status:** integrity and authorization claims = tested; factual evidence/provenance = **OPEN / NOT IMPLEMENTED**.

### H3 — No Reconciliation Coordinator or runtime caller is established

The inspected Worker entry path does not invoke `claimTask` or submit the signed evidence envelope. The scheduled signer policy has no TRA principal or reconciliation issuance operation. No bounded Coordinator runtime, evidence collection route, retry/idempotency service, or positive-path external caller was found in the inspected path.

**Status:** Ledger API capability = implemented; end-to-end operational path = **NOT FOUND / NOT IMPLEMENTED**.

### H4 — Source/runtime parity blocks live use

The tracked Wrangler TOML declares Ledger/TenantDirectory/KnowledgeStore bindings, but not the two reconciliation evidence variables. More importantly, the live Worker settings inventory on 2026-12-03 did not show those Durable Object bindings or the reconciliation key/issuer configuration on either active Production or Staging Worker. The deployed versions therefore cannot be assumed to contain or operate the current-main reconciliation path.

**Status:** source contract = present; live Staging/Production bindings and keys = **ABSENT FROM OBSERVED SETTINGS / NOT VERIFIED**.

### H5 — Startup readiness for the optional feature is not a release gate

The verifier exports `validateReconciliationEvidenceConfig`, and the Durable Object tests exercise it. No explicit invocation of this helper as a Worker startup/readiness gate was found in the inspected runtime path. Missing/malformed evidence configuration fails closed when evidence is verified; however, the system does not currently prove that the feature is configured, operational, or backed by an authorized TRA.

**Status:** strict verifier validation = implemented; explicit operational readiness attestation = **OPEN**.

### H6 — External side effects are not proven to be fenced

The Ledger advances a Lease generation, and tests prove stale-generation renewals are rejected. This does not prove every tool/GitHub/shell/downstream side effect checks that generation or uses a separate idempotency/fencing token. Lease expiry is not proof that the old process has stopped.

**Status:** Ledger-local fencing = tested; all external side-effect fencing = **UNKNOWN**.

### H7 — Runtime clock integrity remains a bounded assumption

The commit path uses the Durable Object's wall clock and a persisted per-worker high-water mark to prevent caller-time injection and detect large backward jumps. This closes the asynchronous verification/expiry window in the tested runtime. It does not independently attest the host clock or protect against a compromised runtime clock.

**Status:** monotonic high-water behavior = tested; independent time attestation = **UNKNOWN**.

## 5. Current-main regression evidence

The Durable Object test file contains:
- Strict Ed25519 public-key config validation, including duplicate raw JSON members and duplicate key aliases.
- Positive recovery of one expired Lease, one generation increment, one evidence consumption, and stale-generation renewal rejection.
- Replay of the same evidence ID with a newly signed later-generation envelope is rejected.
- Evidence expiry during asynchronous signature verification is rejected without changing Lease state.
- A Lease that expires during asynchronous verification is observed at commit time and can only be reassigned with matching valid evidence.
- KID-to-issuer substitution is rejected; the correctly matched KID/issuer pair remains valid.
- Negative cases for unapproved issuer, altered generation, tampered Ed25519 signature, non-canonical Base64URL signature alias, wrong tenant, wrong project, wrong prior owner, wrong audience, wrong operation, legacy v1/HMAC format, and expired evidence.
- Caller-supplied JSON such as `{ checked: true, priorGeneration, evidenceRef }` is not authorization. Expired Lease claim/renew/release/transition attempts fail closed; task/Lease/outbox rows remain unchanged and rejected one-time assertion JTIs remain unconsumed.

The private signing keys used by tests are generated in memory and are not checked into the repository or deployed.

## 6. Required architecture before Production activation

Preserve the selected A+B+C separation:
- **A — Independent Trusted Reconciliation Authority:** independently evaluates source evidence, counter-evidence, source independence, and policy; signs narrow authorizations using private key custody outside the Worker/Ledger trust boundary.
- **C — Reconciliation Coordinator:** gathers bounded evidence, coordinates retries, records request state, and resolves ambiguous outcomes. It has no Lease-write authority and cannot self-issue authority.
- **B — Ledger:** verifies the TRA public-key signature, KID/issuer/policy mapping, task/scope/owner/generation/operation/audience binding, expiry, revocation/readiness policy, and one-time evidence ID, then performs the only atomic Lease-state mutation.

Before live activation, require independent evidence for signer governance/key custody, evidence provenance and counter-evidence, Coordinator reachability, startup/readiness behavior, external side-effect fencing, live Staging bindings/version provenance, rollback, and a production approval decision.

## 7. Acceptance matrix

| Requirement | Current-main status | Evidence boundary |
|---|---|---|
| Ed25519 public-key-only verifier | **PASS — source/tests** | Durable Object verifier and strict config tests |
| KID-to-issuer binding | **PASS — source/tests** | Cross-issuer substitution negative test |
| Tenant/project/task/owner/generation/audience/operation binding | **PASS — source/tests** | Signed claims and negative substitution tests |
| Evidence one-time consumption and Lease-generation advancement | **PASS — source/tests** | Atomic positive/replay tests |
| Caller timestamp injection and async expiry races | **PASS — source/tests** | Monotonic clock and expiry-race tests |
| Independent TRA and private-key custody | **UNKNOWN / NOT IMPLEMENTED** | No production signer or external custody evidence |
| Evidence provenance, source independence, counter-evidence | **OPEN / NOT IMPLEMENTED** | Not in signed claims or runtime evidence pipeline |
| Coordinator and external runtime route | **NOT FOUND** | No claimTask/reconciliation route in inspected Worker entry path |
| Live evidence keys/issuer allowlist | **NOT PRESENT IN OBSERVED SETTINGS** | 2026-12-03 Cloudflare settings inventory |
| Live Ledger/TenantDirectory/KnowledgeStore bindings | **NOT PRESENT IN OBSERVED SETTINGS** | Active Production/Staging Worker settings |
| Startup readiness for TRA/config | **OPEN** | Validator exists; startup gate not found |
| External side-effect generation fencing | **UNKNOWN** | No end-to-end tool/downstream proof |
| Production/Staging recovery acceptance | **NOT RUN / NOT APPROVED** | No deployment or live recovery test |

## 8. Release verdict

**Ledger-side Ed25519 evidence consumer:** IMPLEMENTED and TEST-SUPPORTED.  
**Independent Trusted Reconciliation Authority:** NOT ESTABLISHED.  
**Evidence truth/provenance:** NOT ESTABLISHED.  
**Coordinator/runtime integration:** NOT IMPLEMENTED in the inspected path.  
**Live source/runtime parity:** BLOCKED by observed binding/configuration gaps.  
**Production lease recovery readiness:** NOT APPROVED.  
**Production deployment or live lease recovery:** NOT PERFORMED.

No Cloudflare settings, secrets, keys, bindings, schema, routes, live Lease records, Staging resources, or Production resources were changed by this audit.
