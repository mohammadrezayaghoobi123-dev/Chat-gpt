# Trusted Reconciliation Authority — Current-Main Hostile Audit (2026-12-03)

**Repository:** `mohammadrezayaghoobi123-dev/Chat-gpt`  
**Inspected main:** `2f9f7149bcae0c41fd31739b5d91b17dc6129420`  
**Audit scope:** source implementation, authorization boundary, runtime reachability, Cloudflare bindings, release posture, and adversarial tests  
**Production authorization:** NONE  
**Operational actions in this audit:** GitHub GET-only inspection and Cloudflare GET-only inventory; no secret values were read and no Cloudflare resource was modified.

## 1. Decision summary

The Ledger-side expired-lease reconciliation consumer is implemented in source and has a positive Ed25519 verification path with atomic evidence consumption and lease-generation advancement. Its fail-closed and positive-path behavior is covered by Durable Object tests.

That is **not** evidence that an independent Trusted Reconciliation Authority (TRA) is operational. The inspected repository does not establish a separately governed signer, private-key custody, evidence-source provenance, a Reconciliation Coordinator, or a request path that invokes the Ledger recovery method. The live Cloudflare inventory also does not contain the Ledger or TenantDirectory Durable Object bindings/namespaces needed by the tracked configuration.

**Current classification**

| Claim | Classification | Basis |
|---|---|---|
| Ledger can verify a v2 Ed25519 reconciliation envelope | PROVISIONALLY SUPPORTED | Current verifier source and Durable Object tests |
| Successful signed evidence can atomically reclaim an expired lease and advance generation | PROVISIONALLY SUPPORTED — source/test only | Positive-path test and current Ledger transaction |
| Evidence ID replay is rejected | PROVISIONALLY SUPPORTED — source/test only | Consumed-evidence row and replay regression |
| A separately governed TRA signer exists and owns the private key | UNKNOWN / NOT ESTABLISHED | No signer implementation or custody evidence inspected |
| The evidence truthfully proves the previous worker is unable to act | UNKNOWN | A valid signature authenticates claims; it does not prove their factual truth |
| A Coordinator or authorized runtime route invokes reconciliation | NOT FOUND IN INSPECTED ENTRY PATHS | `index.js` exports the Durable Object class; `worker.js` has no Ledger reconciliation call site |
| Production/Staging are running the inspected Ledger version with required bindings | NOT SUPPORTED BY LIVE INVENTORY | Current Cloudflare bindings/namespaces do not contain the Ledger/TenantDirectory classes |
| Live reconciliation is Production-ready | REJECTED / NOT APPROVED | Operational and trust-boundary gates remain open |

The previous 2026-12-02 HMAC-oriented audit is retained as historical evidence, not silently rewritten. It predates the public-key-only Ed25519 change merged through PR #530 and is no longer an accurate description of the current verifier. The 2026-12-02 Ed25519 specification remains the current protocol baseline; this document supersedes the older audit's status conclusions where the source has since changed.

## 2. Source baseline and provenance

The inspected `main` ref resolves to `2f9f7149bcae0c41fd31739b5d91b17dc6129420`.

| Component | Current-main blob SHA | Observed responsibility |
|---|---|---|
| `cloud-engineering-connector/orchestrator-ledger.js` | `35662c3f39440e5bf3bcde0e7066100b5babc25d` | Sole local SQLite lease/task and Outbox receipt state writer |
| `cloud-engineering-connector/orchestrator-reconciliation-evidence.js` | `8976dff681fe200653de04c7f30349eab28bfba5` | Exact-envelope Ed25519 public-key verifier |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-reconciliation-evidence.test.js` | `7a8b12944f5fc5933e46ecab23f5f6377ef94f4e` | Positive, replay, expiry-race, issuer-binding, and negative-path Durable Object tests |
| `cloud-engineering-connector/orchestrator-worker-identity.js` | `fc3adc086a0ae596a1df0c2c651ffe6a604b6743` | Strict v2 event-scoped Outbox Consumer assertion schema with primitive-type validation; other signer roles retain their existing contract |
| `cloud-engineering-connector/cloudflare-test/orchestrator-worker-identity-scope.test.js` | `1b7a1c384dcb7253b27034172b024a05a63e7860` | Positive and hostile mutation/type tests for event-scoped Consumer assertions |
| `cloud-engineering-connector/cloudflare-test/orchestrator-ledger-outbox-atomic-receipt.test.js` | `7dacdb01e5d9e15d30d9d8f8184c161346af88b7` | Atomic receipt/settlement, external-delivery ambiguity, rollback, replay, and event-substitution tests |
| `cloud-engineering-connector/index.js` | `4685b218fad92f8fe5b913c7e710a1067458d3b5` | Exports `OrchestratorLedger` and `TenantDirectory`; default export is the public Worker |
| `cloud-engineering-connector/worker.js` | `8911b4fc7df279ecbea7689506e0f814b2414dff` | Public MCP/HTTP Worker; no `claimTask`, reconciliation envelope, or `ORCHESTRATOR_LEDGER` invocation found in this file |
| `cloud-engineering-connector/wrangler.toml` | `29017471a2589d8dfae43318df1dc39418c57d9a` | Declares Ledger and TenantDirectory bindings/SQLite exports in tracked source configuration |

Relevant source integrations:
- PR #530 merged commit `9c32165521dcf96603bc97e230611da2c429302d` introduced the public-key-only Ed25519 v2 verifier and Ledger-side checks.
- PR #541 merged commit `072cd6d49c6ba7bbcb808f7fae2ece20eb117a88` added a second hostile regression test proving caller-shaped evidence cannot bypass expired-lease fencing and that rejected assertion JTIs are not consumed.
- PR #546 merged commit `8c362b76f9ced21ce53bac3f7a9d036911afaf03` introduced Schema v14, generation-bound Outbox Receipts, and atomic Receipt + Outbox settlement. Legacy receipts retain generation 0 and remain untrusted.
- PR #548 merged commit `2cc1018b408e3c753400531d68af547927af342b` fixed a distinct cross-event Consumer-assertion transfer flaw using event-scoped v2 claims.
- PR #551 merged commit `2f9f7149bcae0c41fd31739b5d91b17dc6129420` hardened the v2 Consumer scope parser to require actual string identifiers and added mutation/malformed-type tests.
- Current `main` is later than these commits; this audit is pinned to the exact ref above.

## 3. Implemented Ledger protocol

### 3.1 Verifier contract

The current verifier:
- Uses Ed25519 verification; the Ledger receives public-key material, not the signing private key.
- Parses a bounded KID-to-entry map. Each entry has exactly `issuer` and `publicKey`; public keys decode canonically to 32 bytes.
- Binds each KID to one issuer and independently requires that issuer to be in the configured issuer allowlist.
- Rejects legacy HMAC key entries, v1 signatures, unknown fields, duplicate JSON object member names (including escaped aliases), duplicate public-key aliases, malformed/canonical-encoding violations, incorrect signature length, and invalid signatures.
- Binds signed v2 claims to audience `orchestrator-ledger`, operation `reconcileExpiredLease`, tenant, project, task, previous lease owner, prior generation, evidence ID, issuer, issue time, and expiry.
- Enforces a maximum evidence lifetime of 300,000 ms and a 30,000 ms future-issued tolerance during pre-verification.

The public key proves only that the holder of the corresponding private key signed the claims. It does not prove that the claimed process is dead, that evidence was collected independently, or that a policy decision is correct.

### 3.2 Atomic claim/recovery sequence

The current `OrchestratorLedger.claimTask()` performs:
1. Validate tenant/project scope and the Agent's operation-scoped Worker assertion.
2. Verify the optional Ed25519 reconciliation envelope asynchronously, outside `transactionSync`.
3. Hash the complete envelope for the consumed-evidence record.
4. Enter the synchronous Durable Object SQLite transaction.
5. Sample the Durable Object wall clock, compare it with the persisted per-worker high-water mark, and advance the clock only from that trusted sample (not from caller-supplied future `now`).
6. Re-check evidence time validity at commit time, then inspect the current task, assignment, lease owner, expiry, and generation.
7. Require the signed task, previous owner, and prior generation to match the current persisted lease.
8. Reject a previously consumed evidence ID.
9. Consume the Worker assertion and insert the one-time evidence record in the same transaction.
10. Update the lease using the prior generation as a conditional predicate, increment the generation, and synchronize the claim-candidate projection.

This is a local Durable Object/SQLite atomicity claim. It is not a distributed transaction across the TRA, Coordinator, Cloudflare Workers, GitHub, or other external systems.

### 3.3 Test evidence on current main

The current Durable Object suite includes:
- valid signed recovery from generation 1 to generation 2;
- one-time evidence-ID consumption and re-signed replay rejection;
- stale-generation renewal rejection after reassignment;
- evidence expiry during asynchronous signature verification;
- lease expiry during asynchronous verification, with the commit-time clock determining the result;
- KID-to-issuer substitution rejection and matching-key acceptance;
- negative controls for unapproved issuer, altered generation, tampered Ed25519 signature, non-canonical Base64URL, wrong tenant/project, wrong previous owner, wrong audience/operation, legacy v1 format, and expired evidence;
- PR #541's caller-shaped evidence tests, which assert no lease/task/Outbox mutation and no rejected-assertion JTI consumption across claim, renew, release, and transition.

The exact PR #541 Connector CI run `46965373928` reported 21 Durable Object test files and 146/146 tests passed, with dependency audit and syntax/Wrangler dry-run checks successful. Staging post-deploy smoke was skipped because no deployment occurred. This is source-level test evidence only.

### 3.4 Outbox Receipt authorization and settlement

The current-main Outbox path is a separate Ledger-side safety boundary. It does not create an independent TRA signer or prove external delivery exactly once.

**Schema v14 and legacy treatment**
- PR #546 added `lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0)` to `orchestrator_outbox_receipts`.
- Existing v13 receipts remain at generation 0. They are explicitly treated as unverified and cannot authorize completion.
- The migration and marker insertion execute inside a Durable Object SQLite transaction. The regression test forces the v14 marker insert to fail, verifies the column/marker/data state, then removes the fault and verifies a clean retry while the legacy row remains generation 0.

**Receipt and settlement boundary**
- `recordOutboxReceipt()` checks the current source event, task, payload, tenant/project attribution, schema version, envelope digest, consumer identity, and active Lease generation.
- It consumes the Consumer JTI, inserts the durable Receipt, and settles the Outbox event/Lease inside one synchronous SQLite transaction. A thrown SQLite failure rolls back the state changes together.
- `completeOutbox()` no longer independently settles an in-progress event without a valid durable Receipt. A completed event can return a replay result only when the Receipt generation, current event generation, and cleared Lease state agree.
- A mismatched generation, missing Receipt, generation-zero legacy Receipt, wrong consumer, or inconsistent event state fails closed.

**Hostile correction — cross-event assertion transfer**
- The first PR #546 implementation used an operation-scoped Consumer assertion. It did not bind the signed assertion to a particular event.
- PR #548's test-only RED phase reproduced the counterexample: an assertion minted for Event A was accepted for Event B; the Ledger returned `recorded: true`. The intended assertion failed while the other 169 tests passed.
- The merged correction uses a strict v2 claim schema for `recordOutboxReceipt`, binding `eventId`, `eventType`, `idempotencyKey`, `tenantId`, `projectId`, `taskId`, `leaseGeneration`, `createdAt`, `schemaVersion`, and `envelopeSha256`. The Ledger verifies the complete expected scope and separately compares tenant/project with the persisted Outbox source row.
- The scope parser now requires primitive string identifiers rather than relying on JavaScript RegExp coercion; malformed/missing/non-string event/task/tenant/project values cannot produce a signed v2 receipt assertion.
- Publisher, Scheduler, Agent, and DLQ assertion wire contracts were left unchanged.

**Exact final-head verification**
- PR #548 Connector CI run `46978284525`: 26/26 test files, 170/170 tests, npm audit 0 vulnerabilities, JavaScript syntax checks, and Wrangler default/Staging dry-runs passed.
- PR #548 Full History Secret Scan run `46978284858`: 5,941 commits scanned; merge resolution coverage 189/189, 0 unsupported, 0 unscanned; no leaks found.
- Historical Gitleaks allowlist necessity remains `UNKNOWN`; the run explicitly did not claim a necessity PASS.
- Staging post-deploy smoke was skipped because no deployment occurred.

This proves only the Ledger's source/test boundary. It does not prove that the production Consumer signer is independently governed, that the external provider effect is idempotent, or that a stale generation is rejected by every external side-effect destination. An ambiguous external delivery can still be repeated; exactly-once external effects are not claimed.

## 4. Hostile findings

### H1 — Evidence truth and provenance remain unproven

The signed envelope authenticates a bounded claim set. It does not include an immutable evidence-package reference, evidence digest, source identity, source-independence statement, counter-evidence, policy version, or a falsifiable decision rationale. A compromised or careless signer could issue a cryptographically valid but factually unsupported authorization.

**Required before activation:** define admissible evidence sources, source independence/correlation rules, freshness, counter-evidence handling, decision rationale, immutable retention, and a policy version. The TRA must emit a decision record that a later auditor can reproduce.

### H2 — Independent signer and private-key custody are not established

The Ledger verifier is public-key-only, which is the correct consumer-side separation. However, the inspected repository contains no independently governed production signer or verified private-key custody, rotation, revocation, compromise response, or emergency shutdown process.

**Required before activation:** implement the signer as a separate trust principal/service; keep private keys outside the public Worker and Ledger; define key rotation/revocation and incident procedures; demonstrate that the Coordinator and Agent cannot sign or self-authorize.

### H3 — Configuration readiness is not established

The verifier consumes `LEDGER_RECONCILIATION_EVIDENCE_KEYS` and `LEDGER_RECONCILIATION_EVIDENCE_ISSUERS`. The tracked `wrangler.toml` does not declare those values, and the Cloudflare Worker settings inventory did not show bindings with those names. The verifier's configuration-validation helper exists, but no production startup/readiness gate was established in the inspected request path.

**Required before activation:** define explicit readiness states (`DISABLED`, `READY`, `MISCONFIGURED`, `REVOKED` or equivalent), validate configuration at a deterministic boundary, and keep reconciliation disabled when issuer/key configuration is absent or invalid. Do not infer readiness from exported class methods.

### H4 — Coordinator and invocation path are not established

`index.js` exports the Ledger class, but the inspected default Worker entry path in `worker.js` has no call to `claimTask`, no reconciliation route, and no Coordinator invocation. A Durable Object method existing in source does not establish an operational caller, scheduling path, retries, or observability.

**Required before activation:** define a narrowly scoped internal invocation contract, authenticate the Coordinator separately from Agents, preserve idempotent request identity across ambiguous retries, and demonstrate bounded recovery without granting the Coordinator lease-write authority.

### H5 — Live Cloudflare state does not match the tracked Ledger configuration

A Cloudflare GET-only inventory on 2026-12-03 observed:

| Worker | Last modified / latest deployment | Relevant live bindings |
|---|---|---|
| `chat-gpt111` | 2026-11-03 14:29:40 UTC | GitHub/MCP secrets, rate limiter; no Ledger or TenantDirectory binding |
| `chat-gpt111-staging` | 2026-11-02 19:15:04 UTC | GitHub/MCP secrets, rate limiter, existing `WRITE_CONTROL`; no Ledger or TenantDirectory binding |
| `master-brain-cloud-agent` | 2026-11-03 14:17:53 UTC | `AGENT_BUDGET`, `AGENT_SESSIONS`, rate limiter, AI binding |

The account's Durable Object namespace inventory contained only:
- `master-brain-cloud-agent_AgentBudget`
- `master-brain-cloud-agent_AgentSession`
- `chat-gpt111-staging_WriteControl`

No `OrchestratorLedger` or `TenantDirectory` namespace was present in that inventory. The existing Staging `WriteControl` namespace is a live SQLite resource and must be preserved; it is not the Orchestrator Ledger.

**Status:** source/runtime configuration parity = BLOCKED. No Cloudflare deployment, namespace creation, binding change, or secret mutation was performed.

### H6 — Lease fencing does not automatically fence external side effects

The Ledger can reject a stale generation at its own state boundary. That does not prove that GitHub actions, shell/desktop commands, third-party APIs, or downstream services reject a stale generation after a lease has expired or been reassigned.

**Required before activation:** inventory each external effect and require an independently enforced generation/fencing token or idempotency contract at the effect boundary. Test delayed/in-flight completion, duplicate delivery, cancellation races, and ambiguous provider outcomes.

### H7 — Safety is better evidenced than liveness

The system deliberately fails closed. If the TRA or Coordinator is unavailable, evidence is disputed, or no acceptable independent source exists, a task can remain blocked. No approved emergency/operator recovery flow, service-level liveness target, bounded escalation, or monitoring/alerting contract was verified.

**Required before activation:** define a controlled administrative recovery process that cannot decrement generations or bypass the Ledger, and measure both false-positive recovery risk and recovery latency.

### H8 — Clock trust remains bounded, not externally attested

The current code prevents a caller-supplied future timestamp from advancing the Ledger's worker clock and rechecks expiry at the transaction boundary. It uses the Durable Object wall clock plus a persisted high-water mark; it does not establish an independently attested time source or protect against a compromised runtime clock.

**Required before activation:** retain the current commit-time fence, define clock anomaly monitoring and incident behavior, and explicitly accept or mitigate the remaining runtime-clock trust boundary.

### H9 — Outbox Consumer authorization is now event-bound; external delivery remains at-least-once

The original Schema v14 receipt path bound the durable Receipt to a Lease generation, but its Consumer assertion was only scoped to the role and operation. PR #548's hostile RED test proved that an unused assertion for Event A could be replayed against Event B. That flaw is fixed on current `main`: the v2 Consumer assertion binds the exact event, tenant/project, task, Lease generation, event creation time, Receipt schema, and envelope digest; the Ledger rechecks tenant/project against the source Outbox row.

**Current classification:** PROVISIONALLY SUPPORTED — exact source/test evidence. Final pre-merge CI passed 170/170 tests and the exact-head full-history scan reported no leaks. No post-deploy Staging smoke was run and no live Worker deployment is claimed.



**Follow-up type-hardening on current main (PR #551)**
- Exact-head Connector CI run `46979157523`: 220/220 Node tests, 26/26 Workers/Vitest files, npm audit 0 vulnerabilities, syntax/configuration checks, and Wrangler default/Staging dry-runs passed. No deploy occurred; the post-deploy Staging smoke was skipped.
- Exact-head Full History Secret Scan run `46979157098`: 6,224 reachable commits inspected; 189 merge resolutions covered, 0 unscanned / 0 unsupported; Gitleaks reported no leaks. Historical allowlist necessity remains `UNKNOWN`.
- PR #551 only changed the Worker identity scope validator and its unit test. It adds a positive event-scoped assertion test, per-field replay mutation tests, and rejection tests for invalid primitive types. It does not wire a real Queue Consumer or grant any new runtime role.

**Remaining external-effect boundary:** a Receipt proves that the trusted Consumer recorded the supplied delivery envelope; it does not make the destination provider's side effect exactly-once. A timeout after provider acceptance can still create an ambiguous outcome. The receiver/provider must enforce event-key idempotency or expose a separately verifiable lookup/reconciliation contract. The Consumer's signing-key custody and production runtime reachability are not established by this source PR.

## 5. Activation gates

| Gate | Required evidence | Current status |
|---|---|---|
| G1 — Ledger consumer | Ed25519 verifier, exact claim binding, atomic one-time evidence consumption, generation increment | PROVISIONALLY SUPPORTED — source/tests |
| G2 — Independent TRA | Separate signer, private-key custody, rotation/revocation, compromise response | UNKNOWN / NOT IMPLEMENTED |
| G3 — Evidence policy | Provenance, source independence, counter-evidence, reproducible rationale, immutable evidence digest/reference | OPEN |
| G4 — Coordinator | Bounded retries, stable idempotency, no lease-write authority, authenticated invocation | NOT FOUND IN INSPECTED PATH |
| G5 — Runtime wiring | Ledger/TenantDirectory namespaces and bindings, evidence config readiness, source-to-deployment provenance | BLOCKED by live inventory |
| G6 — External fencing | Per-effect generation or destination idempotency enforcement with hostile tests | UNKNOWN |
| G7 — Operations | Monitoring, liveness/escalation, incident response, backup/rollback rehearsal | UNKNOWN |
| G8 — Staging acceptance | Approved staging configuration and a post-deploy smoke that exercises the exact deployed version | NOT RUN |
| G9 — Production acceptance | Separately approved release, verified deployment provenance, rollback and runtime smoke | NOT APPROVED |
| G10 — Outbox Consumer scope | Exact event/tenant/project/task/generation/digest binding, atomic one-time Receipt + settlement, cross-event substitution rejection | PROVISIONALLY SUPPORTED — source/tests; live Consumer signer/runtime UNKNOWN |

## 6. Safe next sequence

1. Keep the current Ledger path fail-closed; do not activate it through public MCP routes.
2. Finalize the evidence and counter-evidence policy before implementing the signer.
3. Implement a separate TRA signing boundary and Coordinator contract on isolated branches, with test-only keys in tests and no private key in the Ledger Worker.
4. Add explicit configuration-readiness and issuer/key rotation/revocation tests.
5. Inventory all external side effects and add generation fencing at each effect boundary.
6. Reconcile tracked Wrangler configuration with the actual Cloudflare Staging lifecycle while preserving the existing `WRITE_CONTROL` namespace. This needs a separate reviewed Staging-only release plan.
7. Run the exact-head source CI, full-history scan, adversarial tests, and post-deploy Staging smoke before any Production consideration.

## 7. Release and change-control verdict

- Ledger-side Ed25519 reconciliation consumer: **implemented in source; provisionally supported by tests**.
- Outbox Receipt settlement: **Schema v14, Lease-generation binding, atomic Receipt/settlement, and event-scoped Consumer assertions implemented in source; provisionally supported by tests**.
- Independent TRA signer and factual evidence authority: **not established**.
- Coordinator and live invocation path: **not established**.
- Live Production/Staging Ledger bindings: **absent from the inspected Cloudflare namespace/binding inventory**.
- Positive lease recovery in Production: **NOT AUTHORIZED**.
- Staging deployment or Production deployment: **NOT PERFORMED**.
- External delivery remains at-least-once unless the destination independently enforces idempotency; exactly-once provider effects are **NOT CLAIMED**.
- Schema/key/secret/binding/lease mutation: **NOT PERFORMED**.

This report is an evidence snapshot, not an activation authorization. Any gate closure requires fresh, exact-version evidence and a separately scoped change.
