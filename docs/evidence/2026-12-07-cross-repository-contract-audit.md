# Cross-Repository Contract Audit — 2026-12-07

## Scope and decision boundary

This audit compares the current Master Brain integration candidate with the accessible Backend and MCP Hub pull-request candidates. It is source- and CI-level evidence only. It does not claim deployed parity, production readiness, live tenant isolation, or semantic retrieval.

The owner-approved direction is **Semantic Search Path B with shared Tenant identity**. This supersedes older repository text that described the owner decision as unresolved. It does not authorize silent fallback, deployment, or bypassing the required implementation and verification gates.

## Evidence snapshot

| Component | Exact candidate | Current state | Evidence boundary |
|---|---|---|---|
| Integration candidate | Chat-gpt PR #608, verified head `0c8dd03bd6c127e24321ead52c5272a16508c43c` | Draft / Open / Unmerged; mergeable true | 44 candidate paths; 76 commits ahead / 0 behind current PR #605 base; exact-head CI and Full History Secret Scan SUCCESS |
| TenantDirectory / Ledger revocation parent | Chat-gpt PR #605, `548ceebd8eaa0e60177f4b72d786597c76517d61` | Draft / Open / Unmerged | Exact-head Cloud Engineering Connector CI, Gitleaks Allowlist Integrity, and Full History Secret Scan all passed |\n| Backend governance/runtime | Master_Brain PR #2, `fa99a5e662d8c6d903296af4ee670beb4131df6a` | Draft / Open / Unmerged | Runtime Build and Contract CI passed; root CI and organization policy fail closed because Production checklist is 0/120 complete |
| Backend security audit | Master_Brain PR #19, `029cafd87d3f25e7dcfe06d076059fde7d48bb5a` | Draft / Open / Unmerged; stacked on PR #2 | CI, Quality Gate, and organization policy passed on current head. The source-tested head was `5befeb7d08cc9c268e8025b8ff49d2c649268453`; comparison confirms the one-commit difference to current PR head changes only the evidence-matrix document |
| Backend tenant contract | Master_Brain PR #17, `6e179cf74a8af601be78bcd42d6a84ef1aab6045` | Draft / Open / Unmerged | Documentation proposal only; not runtime implementation |
| Backend semantic/tenant design | Master_Brain PR #20, `fd7470d34f813cdaacf82ed8baa3e17db8508f66` | Draft / Open / Unmerged; mergeability false | Design-only; no runtime source, API, schema, migration, Hub, or Production change |
| MCP Hub combined search candidate | Master-Brain-MCP-Hub PR #58, `76cce4d93e160a5c052b4a3106bc4616d10eb2e3` | Draft / Open / Unmerged | Hub CI and pinned Backend integration passed; no Gitleaks or Sonar result on this exact head |



**Candidate synchronization note (2026-12-07):** PR #608 now includes the exact PR #605 parent head `548ceeb...` as its first merge parent and the prior candidate head `b0c929...` as its second parent. The sole overlapping file was `orchestrator-ledger.js`; all 20 candidate patch hunks applied with unique exact context. The candidate CI and full-history scan must pass on the final post-documentation SHA before source-level clearance can be reconsidered.

## Findings

### F1 — Semantic search is not implemented end to end

Backend route source at `infra/src/index.js` (blob `2af03c436e04f9a522abd81d06e7ad79eeb976b5`, PR #19 source revision) returns HTTP 501 with `SEMANTIC_SEARCH_UNAVAILABLE` for `mode=semantic`. It accepts only `keyword` and `hybrid`.

MCP Hub PR #58 `src/tools/search.ts` (blob `d0659bc036465f1f252d7b284ee8a16378b48f98`) exposes only `keyword` and `hybrid`; its result type likewise represents only those two modes. This is truthful relative to the current Backend, but it is not completion of the owner-approved Path B.

**Disposition:** semantic retrieval = NOT IMPLEMENTED / NOT ESTABLISHED. No silent fallback is permitted. Backend embedding lifecycle, retrieval, evaluation, migration, cost controls, and rollback remain required before Hub advertises semantic mode.

### F2 — Shared Tenant identity is not yet a cross-repository runtime contract

Backend PR #17 is a documentation-only authorization proposal. Backend PR #20 explicitly records that the current Backend has no verified Tenant principal or Tenant-scoped BrainEntry schema. Its PostgreSQL 16 Compose image has no demonstrated pgvector support.

The Chat-gpt candidate's shared service principal is scoped to the Ledger/MCP Worker boundary. It is not proof that Backend routes, BrainEntry persistence, Hub client requests, Dashboard, or OpenClaw enforce the same signed Tenant identity and authorization epoch. It also does not provide per-human attribution.

**Disposition:** shared Tenant identity = OWNER-APPROVED DESIGN DIRECTION; end-to-end runtime enforcement = NOT ESTABLISHED. The service principal is not to be represented as a human identity.

### F3 — B0 identity-authority discovery is not complete

The source-level authentication seam is currently service-token based:

- Backend `infra/src/auth.js` blob `3ca59b1b1463ec99c383810a7016deeefae43e69` validates one configured `API_TOKEN` as a Bearer credential. The middleware does not construct a verified Tenant principal or validate a signed Tenant assertion.
- MCP Hub `src/brain/client.ts` blob `c76391644e28512deb3f6ae83741ee28ad0c9d95` sends its configured API key as the Backend Bearer credential. This is service authentication, not an end-user identity assertion.
- Chat-gpt Ledger verifies signed reviewer membership assertions for its own operations. That internal verifier is not proof that the Backend's Brain API receives or verifies the same Tenant identity.

The Path B design correctly leaves the exact shared issuer, subject, Tenant claim, audience, algorithm, JWKS/key-discovery source, and Hub token transport unresolved rather than inventing them.

**Disposition:** B0 identity-authority discovery = OPEN. Do not treat `API_TOKEN`, a caller-supplied `tenant_id`, or the Ledger's reviewer assertion as a substitute for the authoritative shared user/Tenant identity contract.

### F4 — Hub's pinned integration proof is narrower than the full-system claim

MCP Hub PR #58 pins Backend source commit `5befeb7d08cc9c268e8025b8ff49d2c649268453` and its integration workflow passed. This proves the tested Hub client against that immutable Backend candidate for the tested contract. It does not prove semantic retrieval, Tenant authorization, Dashboard propagation, OpenClaw execution, or production parity.

The current Backend PR #19 head is one documentation-only commit ahead of the pinned source; the runtime source files are unchanged in that delta. This does not invalidate the pinned source test, but the tested revision must remain explicit.

### F6 — Lease-renewal authorization is only partially implemented

PR #605 now includes a version-2 TenantDirectory signer assertion for `signLeaseRenewalPermit`, a distinct reservation-bound assertion contract, and an Admission Signer test proving that the Ed25519 signer can sign the renewal payload. The exact PR #605 head CI passed these tests.

However, source inspection of that same head shows:

- `identity/tenant-directory.js` contains no `reserveLeaseRenewal` operation or `leaseRenewalReservationId` handling.
- `orchestrator-ledger.js` contains no `consumeLeaseRenewalPermit` operation or renewal reservation ID binding.
- The seven tests in `orchestrator-ledger-lease-renewal-eligibility.test.js` cover eligibility and projected-fence behavior; they do not prove Directory reservation linearization, reserve-first completion after revocation, exact reservation replay, or atomic permit consumption.

The current Ledger `renewLease` path still relies on the projected local membership fence. It is not yet the complete Directory-reserved, signer-authorized, Ledger-consumed protocol described in the new design document.

**Disposition:** Lease renewal = PARTIALLY IMPLEMENTED. The signer assertion and Ed25519 signing seam are present; Directory reservation, immutable reservation persistence, Ledger permit verification/consumption, idempotent result recovery, and revoke-first/reserve-first race tests remain NOT IMPLEMENTED / NOT ESTABLISHED. Do not claim the design as an operationally complete lease-renewal security boundary.

### F5 — Backend governance gate remains closed

Backend PR #2 has passing runtime and quality workflows, but its Root CI and organization policy workflows fail closed because the Production checklist remains 0/120 complete. These 120 items are readiness requirements, not 120 independently confirmed vulnerabilities. The release gate must not be bypassed by mass-checking or reclassifying checklist items without evidence.

## Required atomic sequence

1. Preserve PR #608 as Draft while the historical Gitleaks finding remains unresolved.
2. Resolve the historical finding through evidence from the credential owner. Do not copy, print, or request the secret value in chat. If it is a credential, rotate/revoke through its owner and handle history remediation under an explicit safe procedure. If it is public metadata, prove the exact semantic type and add only a narrowly scoped exception after necessity tests.
3. Implement Backend Path B in independently reviewable slices: Tenant principal contract; Tenant-scoped BrainEntry schema and migrations; embedding provider abstraction and lifecycle; semantic retrieval; hybrid/semantic evaluation; quotas/cost controls; failure semantics; rollback.
4. Bind MCP Hub requests and responses to the same signed shared Tenant identity and reject caller-supplied tenant selectors without verified membership.
5. Add cross-repository CI that pins immutable Backend and Hub SHAs and tests tenant isolation, cross-tenant negative cases, stale/revoked membership, semantic retrieval quality, and no silent fallback.
6. Reconcile Dashboard and OpenClaw contracts. OpenClaw remains a required capability with status DEFERRED / NOT OPERATIONALLY VERIFIED until its runtime is independently proven.
7. Only after all source, security, CI, runtime-parity, and production-authority gates pass may merge/deployment be reconsidered.

## Explicit non-claims

- No Backend or MCP Hub PR was merged or modified by this audit.
- No semantic embedding, vector database, or TenantDirectory production migration was deployed.
- No Cloudflare secret values, bindings, or live Durable Object namespaces were read or changed.
- No Main, Production, or live Staging resource was modified.
- A green CI run on one repository does not establish whole-system readiness.


**Final candidate verification (2026-12-07):** On `0c8dd03...`, Cloud Engineering Connector CI and Full History Secret Scan both passed. The full-history workflow completed its two-parent merge-resolution scan and all fetched-ref/reachable-commit scan. The three Gitleaks policy/validator/test blobs are identical to parent PR #605 head `548ce...`, where Gitleaks Allowlist Integrity passed. Semantic Search Path B, end-to-end shared Tenant identity, and the complete lease-renewal reservation/consumption protocol remain open implementation gates.
