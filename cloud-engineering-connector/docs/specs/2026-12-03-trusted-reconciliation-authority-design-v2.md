# Trusted Reconciliation Authority — Architecture Specification v2

- **Status:** Proposed target architecture; current Ledger consumer is implemented, but the independent authority and Coordinator are not.
- **Date:** 2026-12-03
- **Repository baseline:** `main@8c362b76f9ced21ce53bac3f7a9d036911afaf03`
- **Decision:** Hybrid A+B+C with strict separation of evidence, orchestration, and state mutation.
- **Cryptographic contract:** Ed25519 verifier-only envelope v2, as specified in [Reconciliation Evidence v2 — Ed25519 Verifier-Only Key Contract](./2026-12-02-reconciliation-ed25519-public-key-only.md).
- **Production impact:** None. This document does not authorize code, schema, secret, Cloudflare, deployment, or live lease changes.

## 1. Executive decision

Adopt a controlled hybrid of three components:

1. **A — Independent Trusted Reconciliation Authority (TRA):** independently evaluates evidence and signs a narrowly scoped authorization with a private key held outside the Worker/Ledger trust boundary.
2. **C — Reconciliation Coordinator:** gathers bounded evidence, manages request identity and retries, and resolves ambiguous outcomes. It has no authority to mutate Lease state and cannot mint TRA authorizations.
3. **B — Orchestrator Ledger:** verifies the TRA public-key signature and current Lease state, consumes the evidence identifier once, and performs the sole atomic Lease-state mutation.

This is not a three-way distribution of write authority. It is a separation of evidence evaluation, workflow coordination, and authoritative state mutation. **Only the Ledger commits Lease ownership or generation.**

### Current implementation boundary

The current main branch implements part of B:
- Ed25519 v2 evidence verification with public-key-only configuration.
- KID-to-issuer binding and an independent issuer allowlist.
- Signed audience, operation, tenant, project, task, previous-owner, prior-generation, evidence-ID, issuer, and time claims.
- Atomic consumption of an accepted evidence ID with Lease generation advancement and Claim Candidate synchronization.
- Durable Object tests for positive and negative paths, replay, stale generation, time races, issuer substitution, and caller-controlled evidence.

The current main branch does **not** establish:
- a separately governed TRA signer and production private-key custody;
- evidence-source provenance, source independence, counter-evidence, or a falsifiable evidence decision;
- a running Coordinator or Worker/API route that invokes the positive recovery path;
- live reconciliation public-key/issuer configuration on Staging or Production;
- generation fencing across every external side effect.

Current status is therefore: **Ledger consumer = implemented/test-supported; end-to-end reconciliation service = not implemented / unknown; Production recovery = not approved.**

## 2. Goals and non-goals

### Goals

- Preserve fail-closed behavior whenever evidence, identity, scope, policy, key configuration, or current Lease state is missing or ambiguous.
- Prevent an Agent, Worker, Coordinator, or caller-supplied JSON object from self-authorizing recovery.
- Bind every authorization to one task, one tenant/project, one previous owner, one prior generation, one operation, one audience, one issuer, and a short validity interval.
- Make replay resistance and Lease reassignment atomic at the Ledger.
- Preserve stale-worker fencing after a successful recovery.
- Make Coordinator retries idempotent and observable without giving the Coordinator Lease-write authority.
- Separate Safety from Liveness; an indefinitely blocked task is not evidence that the Safety property has passed.
- Record counter-evidence, uncertainty, and why a decision changed before enabling production recovery.

### Non-goals

- Treating lease expiry alone as proof that a process is dead.
- Treating a heartbeat timeout, network partition, or unreachable host as conclusive termination evidence.
- Allowing the TRA or Coordinator to update Lease rows directly.
- Assuming SQLite transactions make external network/tool side effects atomic.
- Treating a valid signature as proof that the underlying evidence is true.
- Enabling automatic Production recovery in this design phase.

## 3. Authority and trust-boundary matrix

| Principal/component | May observe evidence | May issue TRA authorization | May coordinate retries | May mutate Lease state |
|---|---:|---:|---:|---:|
| Agent / execution Worker | Limited operational observations | No | No | No |
| Reconciliation Coordinator | Yes, under source policy | No | Yes | No |
| Trusted Reconciliation Authority | Independently evaluated evidence | Yes | No | No |
| Orchestrator Ledger | Current authoritative state | No | No | **Yes — sole writer** |
| External evidence source | Source-specific facts only | No | No | No |

The Ledger must not trust a Coordinator statement that evidence was checked. It verifies the TRA signature and independently re-checks its own task/Lease state. The TRA must not rely solely on a statement from the Worker whose Lease is under review.

## 4. Evidence evaluation and authorization contract

### 4.1 Evidence evaluation

The Coordinator should create a stable, idempotent reconciliation request and gather bounded evidence from independently governed sources. The TRA evaluates:
- source identity and provenance;
- freshness and expiry;
- independence/correlation between sources;
- contradictions and counter-evidence;
- the narrow claim each source can actually support;
- whether the combined evidence meets a separately approved policy.

A timeout, unavailable source, contradictory evidence, missing artifact, or unresolved provenance must not silently become a positive result. Outcomes should remain explicitly classified as `UNKNOWN`, `DISPUTED`, `BLOCKED`, or `REJECTED` as supported by the evidence. A valid signature alone does not close an evidence-quality question.

### 4.2 Current Ed25519 v2 envelope

The current signed claim set is canonical and includes:
- `v = 2`;
- `audience = orchestrator-ledger`;
- `operation = reconcileExpiredLease`;
- `tenantId`, `projectId`, and `taskId`;
- `previousOwnerId` and `priorGeneration`;
- `evidenceId`, `issuer`, `issuedAt`, and `expiresAt`.

The envelope carries `signature = v2.<kid>.<canonical-base64url-ed25519-signature>`. Each configured KID maps to exactly one issuer and one 32-byte public key. The issuer must also be on the separately configured allowlist. The Ledger holds public keys only.

The current verifier enforces a maximum evidence lifetime of 300,000 ms and a 30,000 ms future-issued tolerance. Unknown/duplicate fields, non-canonical JSON/Base64URL, mismatched KID/issuer, invalid signature, wrong audience/operation/scope/owner/generation, and expired evidence are rejected.

**Do not retrofit additional fields into v2 silently.** Evidence digests, immutable source references, policy version, source identities, source-independence results, counter-evidence summaries, and a decision rationale are proposed additions for a separately versioned protocol (for example v3). Their exact semantics, size limits, retention, privacy, and verification rules must be decided before implementation.

The Ledger currently stores a hash of the received signed envelope with the consumed-evidence record. This proves which envelope was consumed; it is not a digest or validation of the underlying evidence package.

### 4.3 Key custody and lifecycle

Required before live activation:
- private signing key exists only in an independently governed TRA service/HSM or equivalent approved custody boundary;
- no private key is stored in the Ledger, Worker variables, Worker secrets, source files, fixtures, logs, MCP arguments, or Coordinator state;
- explicit key activation, retirement, revocation, compromise response, backup, and emergency-disable procedures;
- issuer-to-KID mapping and allowlist changes are reviewed, versioned, and auditable;
- a rejected or revoked issuer cannot produce a new accepted authorization.

A test-generated private key is only a test fixture. It is not evidence that a production issuer exists.

## 5. Ledger-side pre-verification and atomic commit

The current Durable Object API performs cryptographic verification asynchronously before its synchronous SQLite transaction. This split is mandatory because WebCrypto must not run inside `transactionSync`.

### Phase 1 — asynchronous verification, outside the transaction

- Parse the bounded envelope, enforce exact fields and canonical encodings, and reject duplicate JSON object keys.
- Verify the Ed25519 signature against the configured public-key set.
- Bind KID to exactly one issuer and require that issuer to be allowed.
- Validate audience, operation, tenant/project/task, prior owner/generation, issue time, and expiry.
- Compute a canonical hash of the complete signed envelope.

The verification result is internal to the current Ledger invocation. A caller cannot submit an object that merely claims to be “verified”.

### Phase 2 — authoritative synchronous commit

Within one Durable Object SQLite transaction, the Ledger:
1. Samples the Durable Object wall clock after asynchronous crypto/hash work.
2. Compares that sample with the persisted per-worker high-water mark and fails closed on a backward-clock anomaly outside the configured tolerance.
3. Advances the high-water mark using Ledger time, not the caller-supplied request timestamp.
4. Re-checks evidence expiry at commit time.
5. Reads the current task and Lease with tenant/project scope.
6. Requires the task to be eligible and assigned to the requesting worker under the current policy.
7. Requires the previous Lease owner, expiry, and generation to match the signed evidence exactly.
8. Rejects an evidence ID already present in the consumed-evidence table.
9. Consumes the Agent assertion and inserts the evidence hash/issuer/task/generation/time/scope record.
10. Advances the Lease generation with a conditional old-generation update and writes the new owner/deadline.
11. Synchronizes the Claim Candidate projection.
12. Returns a successful recovery result only after the transaction commits.

Failure of any commit precondition must leave the Lease generation/owner and successful-consumption record unchanged. Rejected operations must not be interpreted as positive evidence or as successful recovery.

### Future key revocation consideration

The current code uses an environment-provided keyset for pre-verification and has no persisted key-policy epoch or dynamic revocation service. Before implementing hot key rotation/revocation, define whether a request verified under an old Worker deployment may still commit after a newer keyset is activated. If this matters to the threat model, bind pre-verification to a keyset/policy epoch and re-check that epoch inside the transaction. This is a design requirement, not a feature currently claimed as implemented.

## 6. State machine

Proposed Coordinator states:
- `REQUEST_CREATED`
- `EVIDENCE_COLLECTION_PENDING`
- `EVIDENCE_READY`
- `TRA_EVALUATION_PENDING`
- `AUTHORIZATION_ISSUED`
- `LEDGER_COMMIT_PENDING`
- `RECOVERY_COMMITTED`

Blocking or terminal outcomes:
- `RECONCILIATION_UNKNOWN`
- `EVIDENCE_REJECTED`
- `RECONCILIATION_DISPUTED`
- `RECONCILIATION_CONFLICT`
- `RECOVERY_BLOCKED`

Important distinction: `AUTHORIZATION_ISSUED` is not a Lease grant. Only a successful Ledger commit can produce `RECOVERY_COMMITTED`. Coordinator workflow state must never be treated as authoritative Lease state.

## 7. Safety and Liveness invariants

### Safety invariants

- **S1 — Sole writer:** only the Ledger changes Lease owner or generation.
- **S2 — No self-authorization:** Agent and Coordinator inputs cannot mint a TRA authorization.
- **S3 — Exact scope:** task, tenant, project, audience, operation, prior owner, and prior generation are signed and rechecked.
- **S4 — KID/issuer binding:** one KID maps to one issuer; unknown or mismatched mappings fail closed.
- **S5 — Expiry at commit:** evidence is revalidated against Ledger time after asynchronous verification.
- **S6 — One-time evidence:** an accepted evidence ID cannot be replayed, even if a later envelope is re-signed with a new prior generation.
- **S7 — Stale-worker fencing:** every prior generation is stale after a successful reassignment.
- **S8 — Atomic commit:** Worker assertion consumption, evidence consumption, Lease generation/owner, and Claim Candidate synchronization commit or roll back together.
- **S9 — Fail closed:** missing, stale, contradictory, unavailable, or unverifiable evidence never grants a Lease.
- **S10 — Auditability:** decisions record a traceable request, evidence identity/digest, issuer, policy version when defined, and reason code without logging secrets.

### Liveness invariants

- **L1 — Bounded retries:** Coordinator retries are bounded, idempotent, and use backoff.
- **L2 — Observable blocking:** blocked tasks expose a reason and a retry/review path without weakening the Lease fence.
- **L3 — Explicit uncertainty:** unavailable or ambiguous evidence remains UNKNOWN until reconciled against authoritative state.
- **L4 — No hidden success:** a time-out after an ambiguous commit must be reconciled by reading Ledger state, not by guessing that the Lease was or was not reassigned.

Passing Safety tests does not prove Liveness. A permanently blocked task may preserve fencing while still failing operational availability.

## 8. Threat model and hostile cases

| Threat/failure | Required defense | Falsification test |
|---|---|---|
| Caller-shaped evidence | Raw JSON is never an authorization | Submit `{ checked: true }` and assert rejection/no mutation |
| Wrong issuer for a valid KID | KID-to-issuer binding | Sign with KID A and claim issuer B |
| Forged/tampered signature | Ed25519 verification and canonical encoding | Change signature bytes or unused Base64URL pad bits |
| Cross-tenant/project replay | Signed scope and Ledger-side row scope | Reuse an envelope against a different tenant/project |
| Stale prior generation | Exact prior-generation binding | Reuse after another recovery increments generation |
| Evidence replay | One-time evidence ID in transaction | Re-sign same ID for a later generation |
| Async expiry race | Re-check expiry at commit time | Advance clock while signature verification is paused |
| Worker clock rollback/injection | Ledger-owned high-water time | Supply far-future caller time or move wall clock backward |
| TRA unavailable | Fail closed, bounded retry, UNKNOWN | Timeout during evidence evaluation |
| Key rotation/revocation | Versioned key lifecycle and, if required, policy epoch | Retired/revoked key attempts commit |
| Crash before commit | SQLite transaction rollback | Abort after evidence insert/before Lease state settles |
| Correlated/false evidence | Independent sources and counter-evidence | Present duplicate/correlated sources as independent |
| Compromised Coordinator | No signing or Lease-write authority | Attempt direct Lease mutation/fake TRA status |
| Compromised TRA | Narrow scope, short lifetime, revocation, audit | Attempt cross-task or over-broad authorization |
| External side effect after Lease expiry | Downstream generation fencing and idempotency | Deliver a delayed action from a stale generation |

## 9. Acceptance plan before Production

Required test groups:
- Current-main Ledger tests for the existing v2 verifier and one-time consumption.
- Property/negative tests for every signed claim and key-policy boundary.
- Concurrency tests for simultaneous attempts using the same evidence ID.
- Fault injection at each transaction boundary, proving no partial evidence/Lease/Claim Candidate update.
- Coordinator retry and ambiguous-commit reconciliation tests.
- External side-effect fencing tests for each downstream system.
- Key rotation/revocation and emergency-disable tests.
- Evidence provenance, counter-evidence, and source-independence tests against actual governed source adapters.
- Staging acceptance and source-to-deployed-version provenance after an approved runtime rollout.

Each result must record setup, injected fault, expected state, observed state, evidence artifact, and verdict. Unrun tests remain `NOT_RUN`; inconclusive tests remain `INCONCLUSIVE`. Neither is PASS or FAIL.

## 10. Observability and audit record

For each request, future implementation should record:
- stable reconciliation request ID;
- tenant/project/task and previous owner/generation;
- evidence IDs and verifiable digest/reference;
- TRA issuer and KID (never private key or bearer token);
- policy version and evidence-source identities;
- accepted/rejected/unknown/disputed status and reason code;
- Ledger commit result and resulting Lease generation;
- retry count and timestamps from authoritative clocks.

Do not log private keys, signed bearer material, raw evidence containing secrets, or full authorization tokens. Retention and access controls must be defined separately.

## 11. Rollout and rollback gates

No Production rollout is authorized by this specification.

Before any Staging rollout:
1. Establish an independent TRA service and private-key custody/rotation/revocation procedures.
2. Define authoritative evidence sources and exactly what each can prove.
3. Define source independence, counter-evidence, and decision thresholds.
4. Define the Coordinator's limited permissions and idempotency/retry model.
5. Define startup readiness for key/issuer configuration and the disabled state.
6. Bind all external side effects to the current Lease generation or destination idempotency key.
7. Add crash, concurrency, stale-generation, and rollback tests.
8. Verify Cloudflare Staging namespace/binding/key configuration without changing Production.
9. Capture source-to-deployed-version provenance and rollback steps.
10. Obtain explicit Staging approval; Production remains a separate decision.

Rollback must disable new reconciliation issuance/consumption without decrementing generations, restoring stale Leases, or weakening existing fencing. Existing active Leases continue under pre-existing rules. Any emergency path must preserve monotonic generation and produce an auditable decision.

## 12. Open decisions — blockers, not assumptions

- **OD-01:** Which independent evidence sources are authoritative, and what claims can each prove?
- **OD-02:** What source-independence and counter-evidence threshold is required?
- **OD-03:** What exactly constitutes a worker as permanently unable to act, rather than merely disconnected?
- **OD-04:** Who governs the TRA, its private-key custody, rotation, revocation, compromise response, and emergency shutdown?
- **OD-05:** What evidence digest/reference, policy version, and provenance schema should a future signed envelope version carry?
- **OD-06:** What token lifetime, clock-skew, and key-policy epoch/revocation semantics are required?
- **OD-07:** What is the bounded Coordinator retry/liveness contract?
- **OD-08:** Which external side-effect destinations enforce Lease generation or idempotency?
- **OD-09:** What is the retention and audit policy for accepted and rejected evidence?
- **OD-10:** What Staging and Production authorities approve runtime activation and rollback?

These decisions remain open until supported by independent evidence. The design must not silently fill them with implementation defaults.

## 13. Hostile verdict

A valid Ed25519 signature is not proof of worker death or evidence truth. The current Ledger code proves only that a configured public key signed a narrow claim and that the Ledger atomically applied a matching state transition. It does not independently evaluate the evidence package.

The Coordinator and TRA are separate trust boundaries. If the Coordinator can issue authorizations or write Lease state, the separation fails. If the TRA trusts only Coordinator/Worker assertions, the evidence is not independent. If downstream side effects ignore generation, a stale process may still act after the Ledger reassigns the Lease. If evidence becomes unavailable, fail-closed behavior may preserve Safety while leaving Liveness unresolved.

**Verdict:** this is a target architecture, not an implementation authorization. Current main provides a tested Ledger consumer foundation only. Production recovery remains NOT APPROVED.

## 14. Change control

This document does not approve any runtime change, schema migration, key creation/rotation, Cloudflare binding change, deployment, or live Lease recovery. Any implementation must be proposed atomically, backed by falsifiable tests and a hostile review, and independently verified before a separate Staging/Production release decision.
