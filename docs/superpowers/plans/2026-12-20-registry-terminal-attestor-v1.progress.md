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

Not started. Required next:
- Create standalone Worker and separate SQLite Durable Object registry.
- Bind directly to Ledger and TenantDirectory DOs and fetch evidence server-side.
- Verify Ledger v3 Registry proof, historical Directory Reservation signature, Directory acceptance event/outbox/active lock, and exact cross-system scope.
- Persist issuance idempotently before returning a signed assertion.
- Add service binding from connector Worker to the isolated Attestor Worker.
- Do not add a real private key or deploy anything.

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
