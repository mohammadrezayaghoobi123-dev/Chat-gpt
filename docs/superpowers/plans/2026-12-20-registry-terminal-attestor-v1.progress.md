# Execution Progress Ledger

Plan: `docs/superpowers/plans/2026-12-20-registry-terminal-attestor-v1.md`  
Spec: `docs/superpowers/specs/2026-12-20-registry-terminal-attestor-v1.md`  
PR: #760  
Workspace branch: `integration/registry-historical-proof-terminal-v2-20261220`

## Workspace and safety

- The PR branch is the isolated remote workspace. A local Git worktree/terminal is not exposed by the available repository connector.
- Base branch remains unchanged. No merge, deploy, Cloudflare secret provisioning, or production mutation.
- Baseline parent `1bdb7bb1fad2c25974cf89c9d0c79113dcdda2f7` had successful Connector CI and Full History Secret Scan before feature tests were added.

## Completed

### Task 1 — Canonical assertion contract and Registry trust-boundary enforcement

- RED observed: commit `91ddc58d7dd3ce25bd4cce7cb0ae8abe500a02af`; TenantRegistry accepted a terminal Directory receipt without independent Attestor proof and returned `resolved: true`.
- Expanded RED: commit `01da92ad138c2806d2f0c3ec43d80c8b30375498`; 510 tests passed, 2 failed as expected: missing attestation accepted and tampered signature accepted.
- Added strict Ed25519 contract: `cloud-engineering-connector/identity/registry-terminal-attestation.js`.
- Contract tests: `cloud-engineering-connector/test/registry-terminal-attestation.test.js` (pre-existing test contract now satisfied).
- TenantRegistry now verifies exact issuer/audience/subject/operation, claim allowlist, tenant/project/task/operation/outbox/admission/attempt scope, terminal state, Ledger/Directory digests, key status, expiry, canonical payload, and Ed25519 signature before accepting a Directory terminal receipt.
- Added integration regression tests for missing and tampered Attestor proof; positive fixture signs with an ephemeral Ed25519 test key.
- Refactored TenantRegistry to use the shared assertion module rather than duplicate inline verification.
- Exact HEAD `d2e638810a7efac5a8e4b61e8fa7d9d8978c5971`: push Connector CI success and PR Connector CI success. CI evidence: 338 Node tests passed; 512 tests across 49 Vitest files passed; two separate suites 10/10 each; syntax/Wrangler checks passed.
- Full History Secret Scan for that exact HEAD was in progress at the time of this ledger entry; do not infer its outcome.

## In progress

### Task 2 — Independent Attestor Worker and durable issuance registry

**Partially started; not operational.**

- Added `cloud-engineering-connector/registry-terminal-attestor/attestation-registry.js`, a SQLite Durable Object with immutable issuance rows/events, generation/JTI tracking, and guarded `RESERVED` → `ISSUED` transitions.
- Added a test contract for a stable Directory acceptance digest. The digest must be computed from immutable acceptance-event/root fields only; it must remain unchanged when mutable Outbox state advances from `LEASED` to `ACKNOWLEDGED` and the latest event revision changes.
- The issuance registry still needs dedicated tests for reservation replay, evidence conflict, concurrent commit, expired generation, clock rollback, append-only triggers, and integrity failure. Review also identified required hardening before acceptance: recompute and verify `assertionDigest` inside `commitIssuance`, require `nowMs < expiresAt`, compare exact assertion/JTI/generation on read-back, and verify persisted state after commit.
- No Attestor Worker or source Evidence Gateway route has been implemented yet.

**Cross-account transport ruling (supersedes earlier direct-binding notes):**

- The Attestor resides in a separate Cloudflare account. It must not bind directly to source-account `ORCHESTRATOR_LEDGER` or `TENANT_DIRECTORY`.
- The source connector account must expose `POST /internal/registry-terminal-evidence`, protected by Cloudflare Access Service Auth. This gateway uses its local DO bindings to return the authoritative Ledger proof, Directory acceptance receipt, and historical reservation.
- TenantRegistry calls the remote Attestor at `POST /v1/attest` over HTTPS with a Service Token created in the Attestor account and stored only in the source account.
- The Attestor calls the source Evidence Gateway over HTTPS with a different Service Token created in the source account and stored only in the Attestor account.
- No cross-account Durable Object or Service Binding RPC is permitted in either direction. Same-account TenantRegistry-to-TenantDirectory DO calls remain local.
- The second-account creation request returned success, but the current Cloudflare connector cannot enumerate or access that account (403/9109). No Access policy, token, secret, Worker, DO binding, or deployment has been provisioned. Administrative independence also remains unverified until a distinct administrator identity is established.

## Not started

- Task 3: TenantDirectory v18 append-only scope lifecycle and active-lock projection.
- Task 4: TenantDirectory v19 terminal ACK receipt and guarded Outbox transition.
- Task 5: TenantRegistry Resolution receipt and Attestor/ACK validation beyond the Task 1 trust-boundary gate.
- Task 6: TenantDirectory v20 Resolution-gated lock release and retry recovery.
- Task 7: End-to-end hostile verification, CI wiring, key operations documentation.

## Known unresolved boundaries

- Artifact authenticity remains UNKNOWN; no independent Artifact Verifier receipt is proven.
- Cross-repository OIDC/SSO identity federation remains NOT ESTABLISHED.
- Quarantine reconciliation with an already-CLAIMED Directory Registry outbox remains a separate fail-closed saga.
- Cloudflare account-level separation is not established by separate Worker script/key alone.

## Task 2 — Cross-account Evidence Gateway correction

- Ruling: The earlier Attestor Worker implementation declared direct `ORCHESTRATOR_LEDGER` and `TENANT_DIRECTORY` Durable Object bindings and fetched source evidence locally. This contradicts the spec's separate-account boundary. Replace it with HTTPS from the Attestor to the source-account Evidence Gateway; keep source DO bindings exclusively in the source connector account. Cost if this ruling is wrong: the Attestor cannot safely retrieve authoritative evidence across accounts and the deployment boundary is invalid.
- RED observed: commit `a7e4ddb25ea275c240bd057134a6d20a6cda7bf5`, CI run `50692563022`, focused `test:registry-evidence-gateway`: 5/5 failed with the expected missing-route behavior (404 instead of 200/401/403/400/409). No setup or syntax error.
- Gateway implementation started on the same PR branch. Exact-head GREEN is pending; do not mark Task 2 complete until the focused and full checks pass.

### Task 2 — Evidence Gateway and Attestor HTTPS boundary

- Gateway focused GREEN: commit `da32b195a44cd2ba1546b583294c4e45b5774b80`, CI run `50692923251`; `cloudflare-test/registry-evidence-gateway.test.js` reported 5/5 passing. The overall run was subsequently cancelled while the final Attestor registry suite was running because a newer commit superseded it; this is focused-test evidence only, not full CI success.
- Attestor Gateway RED: commit `c58253d71db1329d9a1c70355b49ab6a84454836`, CI run `50693029003`; the new no-source-DO test failed as expected with 503 instead of 200 because the Worker still required local Ledger/Directory bindings.
- Reworked the Attestor to fetch the exact HTTPS Evidence Gateway URL using the source-account Access Service Token, manual redirect handling, a 10-second timeout, bounded 1 MB JSON parsing, strict response keys, and independent validation of Ledger v3 proof, Directory acceptance, and historical Reservation.
- Removed source-account Ledger and Directory Durable Object bindings from the separate Attestor Worker Wrangler config. Only the Attestor's own issuance registry remains bound.
- Exact-head verification after the rework is pending on current PR HEAD; Task 2 remains incomplete until focused Worker tests, the issuance-registry tests without unhandled errors, full connector tests, syntax/Wrangler checks, and exact-head CI pass.



## Live infrastructure evidence update — 2026-12-21

This section records a read-only inspection of the Cloudflare account exposed by the connected Cloudflare API integration and the linked Windows workstation. It is a point-in-time inventory of that access path, not proof about accounts or resources outside the identity's visibility.

### Cloudflare account inventory

- The connected Cloudflare API identity enumerated one accessible account in this session. No second account was returned by the account inventory available to the connector.
- The account's Worker inventory contains exactly these scripts: `chat-gpt111`, `chat-gpt111-staging`, and `master-brain-cloud-agent`.
- The account's Durable Object namespace inventory contains only `master-brain-cloud-agent_AgentBudget`, `master-brain-cloud-agent_AgentSession`, and `chat-gpt111-staging_WriteControl`.
- No deployed Registry Terminal Attestor Worker or Attestor issuance-registry namespace appears in that inventory.
- Cloudflare Access application inventory is unavailable because the account API returns `access.api.error.not_enabled` (HTTP 403 / error 9999). Do not infer an Access policy exists from source comments or JWT verification code.
- R2 bucket inventory is unavailable because the account API returns error 10042: R2 must be enabled through the account dashboard. No R2 bucket or immutable Artifact store is therefore evidenced by this inspection.
- Worker script settings show observability configuration only; no Access application or cross-account trust boundary was evidenced. Existing Workers' presence does not establish that the Attestor is deployed or independently administered.

### Linked workstation credential check

- Remote Arc reached the linked Windows workstation and inspected the PR #760 local worktree.
- Running the repository-local Wrangler CLI's `whoami` returned: `You are not authenticated. Please run wrangler login.`
- No Wrangler deployment or login was attempted. No credential values were read or printed.

### G0 / G1 disposition

- **G0 — independent Terminal Attestor: NOT ESTABLISHED.** The source code describes a separate-account design, but the currently accessible Cloudflare account inventory contains no deployed Attestor Worker, no Attestor Durable Object namespace, and no enabled Access application. A separate account and distinct administrative identity/key custody are not evidenced through the available connection.
- **G1 — independent Artifact Verifier: NOT ESTABLISHED.** No Artifact Verifier Worker, R2 bucket, immutable artifact store, Task-bound manifest, or signed verifier receipt is evidenced by the current inventory.
- These are hard infrastructure/evidence blockers, not code-test failures. Green CI cannot satisfy them. Do not advance to G2–G6, issue Directory ACK, release Scope Locks, deploy, or claim end-to-end integration until G0 and G1 are independently established.
- No Cloudflare resource, Access policy, secret, key, Worker, Durable Object, bucket, deployment, or production setting was created or modified during this inspection.

### Required machine-verifiable evidence to clear the blockers

1. A distinct Attestor Cloudflare account must be visible to an authenticated API identity, with its account ID demonstrably different from the source connector account.
2. The Attestor account must expose its deployed Worker, dedicated SQLite issuance registry, and active Access Service Auth policy. Account ownership/admin identity and signing-key custody must be independently evidenced; a second account under the same administrator is not sufficient for the administrative-independence claim.
3. The source account must expose the narrowly scoped Evidence Gateway protected by its own Access Service Auth policy; the Attestor account must call it using a different Service Token from the one TenantRegistry uses to call the Attestor.
4. G1 must have a separately administered immutable artifact store, an Artifact Verifier identity/key, Task-bound manifest validation, and a persisted signed verification receipt. A bare content digest or an R2 bucket alone is insufficient.
5. Capture read-after-write evidence, tamper/replay/expiry rejection tests, key rotation/revocation/recovery evidence, and cross-account end-to-end smoke results before considering G0/G1 accepted.

