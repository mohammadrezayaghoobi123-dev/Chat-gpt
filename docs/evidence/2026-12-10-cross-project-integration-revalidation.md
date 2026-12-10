# Cross-Project Integration Revalidation — 2026-12-10

- Document ID: MB-AUDIT-INTEGRATION-20261210
- Status: Source/PR metadata revalidation; no merge or deployment authorization
- Audit branch: `audit/master-brain-capability-registry-v1-20261207`
- Audit base at collection start: `53b0c602f951ef28948a47e948b11978b72bc453`
- Repository scope: Chat-gpt, Master_Brain, Master-Brain-MCP-Hub
- Evidence rule: exact refs and PR metadata observed during this audit; workflow evidence is accepted only when its tested SHA matches the cited head.

## 1. Executive finding

The project has meaningful implementation slices across its platform, TenantRegistry, Backend, and MCP Hub, but the repositories are **not yet one integrated operational system**. The principal current blocker is the missing runtime handoff between Chat-gpt PR #603 (Scheduler/Executor/Ledger) and PR #618 (TenantRegistry/TenantDirectory outbox). Separate green PR workflows do not establish this cross-PR contract.

No source implementation, protected API/data contract, Main branch, Cloudflare resource, secret, deployment, or live tenant state was changed in this audit.

## 2. Current candidate inventory

### Chat-gpt

| PR | Head SHA | Base SHA | State | Current interpretation |
|---|---|---|---|---|
| #599 Scheduler Worker | `09466508d025ac3cc3ec6558e83f19872274cc3d` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | OPEN / DRAFT | Parent of #600; platform-global admission path |
| #600 Atomic queue capacity | `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27` | `09466508d025ac3cc3ec6558e83f19872274cc3d` | OPEN / DRAFT | Current parent of #603 |
| #603 Executor integration | `8e1776aac0cf2fc9649f43b51614e304b355bfe2` | `30f67e0d8fc0e48d398fa46fbc3b6a5e70e78b27` | OPEN / DRAFT | 53 files; 5,122 additions / 533 deletions; mergeable metadata is not integration proof |
| #618 TenantRegistry v1 | `ea6b39dc62f1ee79d7e1428440a2b6dd4296fcd5` | `398dd25f2f609c55efeaca84e623608cc9b1a009` | OPEN / DRAFT | 32 files; 6,757 additions / 48 deletions; stacked on TenantRegistry design |
| #629 Security Gate B-02a | `88a26e405047ed541c4dec84cc9a6a7129216f1d` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | OPEN / DRAFT | Isolated SecurityGateLedger/outbox increment; not webhook admission or dispatch integration |
| #630 Security Gate B-02b | `9a08325ffa9afc8c9328ce395683f00a24b9c53d` | `88a26e405047ed541c4dec84cc9a6a7129216f1d` | OPEN / DRAFT | Depends on #629; raw-body HMAC verifier increment; no route, allowlist, re-fetch, policy, or dispatch integration |
| #584 Atomic Integration v2 | `606e0676466a033df4ca62a87e282c5a979b184e` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | OPEN / DRAFT | Design/plan carrier, not operational integration evidence |
| #606 Capability Registry | `53b0c602f951ef28948a47e948b11978b72bc453` | `c17d5385a62d2d1ea3be7ff7577b52be7ffafb8b` | OPEN / DRAFT | Canonical architecture/evidence audit carrier |

### Master_Brain Backend

| PR | Head SHA | Base SHA | State | Current interpretation |
|---|---|---|---|---|
| #2 Governance/release gates | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Parent of #19 |
| #19 Authentication/rate-limit audit | `029cafd87d3f25e7dcfe06d076059fde7d48bb5a` | `fa99a5e662d8c6d903296af4ee670beb4131df6a` | OPEN / DRAFT | Backend candidate; does not by itself prove tenant-scoped BrainEntry ownership |
| #20 Semantic-search Path B design | `fd7470d34f813cdaacf82ed8baa3e17db8508f66` | `5befeb7d08cc9c268e8025b8ff49d2c649268453` | OPEN / DRAFT | Design-only and based on an older #19 snapshot; do not treat as implemented search |

### Master-Brain-MCP-Hub

| PR | Head SHA | Base SHA | State | Current interpretation |
|---|---|---|---|---|
| #58 Search modes + cross-spawn | `ff1579b2d5dbda6c9411080e3e41f71cc5d8b185` | `07c0a5c392a50fbd1b4adde93be033f406e76243` | OPEN / DRAFT | Pins Backend PR #19 at older SHA `5befeb7d08cc9c268e8025b8ff49d2c649268453`; re-pin/compatibility proof required |
| #55 Semantic-search contract audit | `82d6c64aeccdf892e1d52b852bfdacf22c027f75` | `07c0a5c392a50fbd1b4adde93be033f406e76243` | OPEN / DRAFT | Documentation/contract reconciliation; README/API claims must match actual Backend behavior |
| #57 cross-spawn security update | `45ab8147a6ba994c919f181df31b1634e10a9ac0` | `07c0a5c392a50fbd1b4adde93be033f406e76243` | OPEN / DRAFT | Dependency-only candidate; not a substitute for #58 contract verification |

## 3. Confirmed cross-PR integration gaps

### INT-01 — Scheduler/Executor ↔ TenantRegistry/TenantDirectory outbox (CRITICAL)

PR #618 contains a narrowly scoped `claimRegistryOperationOutbox` worker assertion and substitution tests, but the latest exact-head hostile review states that TenantDirectory does not yet consume this capability and exposes no complete atomic claim/lease/ACK worker lifecycle. Its Registry operation receipt reader still reports `terminal:false` and `sourceLedgerReceiptDigest:null`.

PR #603 therefore is not integrated with Registry permit admission or Directory outbox delivery. The Scheduler path does not consume Registry outbox claims/ACKs or the Registry permit admission protocol.

Required order, with no bypass:
1. Implement TenantDirectory atomic outbox claim with worker assertion, request digest, claim request ID, and monotonically fenced lease generation.
2. Implement separate idempotent ACK/terminal-receipt acceptance; ambiguous delivery remains UNKNOWN and the Registry scope lock remains held.
3. Validate terminal Task proof against the established OrchestratorLedger authority and preserve the canonical global Ledger object identity already used by Scheduler/Executor. Do not introduce a tenant-sharded Ledger identity in only one consumer.
4. Persist the Directory terminal receipt and ACK atomically in Directory.
5. Verify the signed/authorized terminal receipt in TenantRegistry and release the Registry scope lock only for an explicitly permitted terminal outcome.
6. Only then connect Scheduler/Executor consumption behind a versioned binding and contract; prove replay, cross-tenant/project/task/outbox/digest substitution, stale-generation, crash-after-delivery, retry, and UNKNOWN recovery.

Do not release scope on timeout, expiry, missing evidence, not-found, or ambiguous delivery. Do not add a second admission path while this contract is incomplete.

### INT-02 — Backend ↔ MCP Hub identity and search contract (HIGH)

- Backend PR #19 is still a candidate, not an operational identity provider or tenant-isolation proof.
- Hub PR #58 pins an older Backend PR #19 source SHA than the currently observed PR #19 head.
- The Backend source audit previously established that one shared service token and caller-supplied metadata do not constitute authenticated per-human tenant identity. Tenant-scoped BrainEntry ownership and database-enforced isolation remain unproven.
- Backend semantic search was previously observed to return HTTP 501. Hub code narrowed runtime modes, but documentation/API claims require exact reconciliation against the currently pinned Backend source.
- PR #20 is a design proposal only; it is not embedding/vector retrieval implementation.

Required order: settle canonical principal/tenant context and server-side ownership in Backend; version and test BrainEntry API; re-pin Hub to the exact Backend contract; verify negative cross-tenant CRUD/search/idempotency and truthful search-mode behavior. Do not expose deletion or semantic-search claims ahead of those proofs.

### INT-03 — Security Gate B-02 chain is isolated and incomplete (HIGH)

- #629 is an isolated ledger/outbox foundation, not a webhook receiver or dispatch implementation. Its own description records no raw-body HMAC verifier, event/action/repository allowlist, authoritative PR re-fetch, policy registry, B signer/key rotation, GitHub App provisioning, OIDC/JWKS claim endpoint, alarm/sweep recovery, end-to-end dispatch, or result reconciliation.
- #630 is stacked on #629 and adds the raw-body HMAC verifier increment. It does not yet close the webhook route, event allowlist, re-fetch, policy decision, outbox-to-dispatch, or result reconciliation path.
- #629's latest recorded hostile review requested changes around a claim/dispatch ambiguous-outcome path that could incorrectly dead-letter an event after delivery. Full-history secret scanning also remains a separate gate; the #629 description records historical findings on an earlier code-bearing head.
- Do not infer exact-head CI or staging readiness from historical workflow results in either PR description.

Keep B-02 separate from the Task Admission/Scheduler path until its own webhook trust, idempotency, dispatch, recovery, and independent result-proof contracts are complete.

## 4. Architecture invariants to preserve

- Backend is the sole BrainEntry persistence authority.
- TenantDirectory is the sole membership/project-policy and Registry operation acceptance authority.
- OrchestratorLedger is the sole Task, Lease-generation, admission-receipt, and execution-state authority.
- MCP Hub is a typed adapter/client, not a Task/Lease/Artifact authority.
- Security Gate B ledger/outbox is a distinct security-workflow authority; do not merge its state into OrchestratorLedger by convenience.
- Cross-service work is a durable-intent/receipt/reconciliation workflow, not a distributed ACID transaction.
- Unknown outcomes remain UNKNOWN; they are never coerced to success/failure.
- OpenClaw remains optional/deferred under MB-DEC-009; core Master Brain must operate without it. No OpenClaw activation is required for this integration wave.
- Preserve the layered architecture and domain islands; do not flatten Backend, Ledger, TenantDirectory, MCP Hub, Security Gate, and proof authority into one service or shared credential.

## 5. Prioritized atomic execution sequence

| Priority | Atomic work item | Entry condition | Exit evidence |
|---|---|---|---|
| P0 | INT-01A: TenantDirectory outbox claim/lease-fencing contract and test-first implementation | Exact #618 HEAD and current source/test inventory frozen; confirm no competing branch edit | RED evidence; atomic claim implementation; negative substitution/stale-generation tests; exact-head CI |
| P0 | INT-01B: Directory ACK and terminal receipt acceptance | INT-01A passes; Ledger terminal-proof schema/authority pinned | Atomic ACK/receipt persistence; duplicate/replay and ambiguous delivery tests |
| P0 | INT-01C: Registry receipt verification and scope-lock release | INT-01B passes; permitted terminal outcome taxonomy approved in source contract | Fail-closed receipt validation; only valid terminal receipt releases lock; no timeout release |
| P0 | INT-01D: Scheduler/Executor integration adapter | INT-01A–C complete; global Ledger identity and binding contract verified | Cross-PR contract tests on one exact candidate SHA; no second admission path |
| P1 | INT-02A: Backend principal/tenant identity and BrainEntry ownership contract | Current Backend source and approved ADR revalidated | Server-derived tenant scope and database isolation design/test gates |
| P1 | INT-02B: MCP Hub exact Backend pin and truthful search contract | INT-02A contract stable | Exact producer/consumer refs and negative tenant/search-mode compatibility tests |
| P1 | INT-03A: Security Gate B-02 webhook/dispatch completion | #629/#630 exact-head hostile findings resolved | End-to-end signed webhook → policy → durable outbox → dispatch → reconciliation proof |
| P1 | Cross-system staging acceptance | All relevant exact-head CI and security gates pass; runtime parity verified | Real staging identity, binding, durable read-back, failure/recovery, and audit evidence |

## 6. Hostile review and stop conditions

- A mergeable GitHub PR is not proof of dependency correctness.
- A green CI run on a parent SHA does not verify a newer head or combined stack.
- PR #618's 418-test report does not prove its outbox worker lifecycle exists; the latest hostile review explicitly distinguishes assertion capability from runtime consumption.
- PR #603's exact-head success does not prove Registry integration.
- A Registry receipt without Ledger terminal proof is not a terminal completion receipt.
- A signature proves integrity/origin under a key policy, not factual correctness or independent verification.
- Never release a scope lock on timeout or absence of evidence.
- Never use the shared MCP bearer as a human identity.
- No Main, Production, secret, binding, namespace, migration, or deployment mutation is authorized by this audit.
- Stop any implementation if the upstream base SHA changes, an authority/contract is unresolved, or a proposed change requires widening a protected API/data contract.

## 7. Next atomic action

Start INT-01A only: inspect the exact current #618 source and tests for TenantDirectory Registry outbox state, write the failing tests first, and implement only the narrowly scoped claim/lease-fencing operation on an isolated branch based on the exact current #618 head. Do not yet implement ACK, terminal receipt, Registry scope release, Scheduler wiring, merge, or deployment in the same change.
