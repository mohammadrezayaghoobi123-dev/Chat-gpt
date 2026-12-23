# Agent Identity Proof Gap — 2026-12-23

## Status

**Confirmed source-level gap; Agent mutation routes fail closed.**

This audit records why the private Orchestrator Runtime does not currently accept Agent-scoped Ledger mutations. It is not evidence that the full deployment inventory is complete.

## Evidence

1. The public Cloud Engineering Connector currently authenticates its shared bearer as the service principal `service:shared-mcp-bearer`. Its source explicitly distinguishes this service identity from a human identity. This proves service authentication, not an individual Agent identity.
2. The Runtime caller assertion binds a caller-selected principal ID, role, operation, canonical request digest, issue/expiry time, and JTI.
3. Before the fail-closed change, the Agent authorization rule checked that `input.workerId` equaled the signed `caller.principalId`. However, every holder of the same shared Agent HMAC key could mint an assertion naming any Agent ID. Equality between two values in one caller-controlled signed assertion is not independent proof of the Agent's identity.
4. A regression test demonstrated that a holder of the shared Agent key could name a victim Agent and reach the Ledger path before the guard. The test failed against the pre-fix Runtime.
5. The Runtime now rejects every Agent-scoped mutation with `agent_identity_provider_unavailable` (HTTP 503) after caller-assertion authentication and before capability minting or any Ledger call. A regression test confirms zero Ledger calls.

## Security decision

Do not distribute a shared Agent signing key and do not infer Agent identity from `workerId`, Task input, tenant membership, or the shared MCP bearer.

Tenant Directory membership and project-policy records authorize a principal after it is known; they are not, by themselves, proof that the caller is that principal.

Agent-scoped Ledger writes remain unavailable until an independent, verifiable per-Agent identity proof is integrated.

## Re-enable acceptance criteria

A future change must satisfy every item below before enabling Agent operations:

1. Each Agent has a distinct credential or public-key identity that cannot be used to mint assertions for another Agent.
2. The Runtime validates the credential against a trusted issuer/registry and checks issuer, audience, principal binding, allowed operation, expiry, and replay identifier.
3. The authenticated principal—not a caller-supplied field—determines `workerId` and the delegated `actorId` in the Ledger capability.
4. Tenant membership and project policy are checked for the authenticated principal and exact Task scope before capability minting.
5. Revocation and key rotation are defined, testable, and fail closed.
6. Negative tests cover cross-Agent impersonation, cross-tenant scope, replay, expired credentials, revoked credentials, and mismatched Task/lease scope.
7. Positive tests prove legitimate Agent operations preserve original Agent attribution in messages and audit records.
8. The complete CI, Sonar, secret-scan, and coverage evidence is reviewed on the exact candidate commit.

## Current verification and limitations

- Latest confirmed CI: 30 test files / 224 tests passed; npm dependency audit, JavaScript syntax, and Wrangler configuration checks passed.
- Latest confirmed Sonar Quality Gate: PASS; 0 new issues, 0 accepted issues, 0 security hotspots, 2.0% duplicated lines.
- Sonar currently reports 0.0% coverage on new code; coverage reporting is not wired, so no coverage percentage is claimed.
- Gitleaks PR-diff scan: no findings.
- Full-history Gitleaks scan: blocked by 17 historical `generic-api-key` findings. Findings are not yet all independently adjudicated; no new allowlist exceptions are added by this audit.
- This PR has not been merged or deployed. Main, Production, live Cloudflare resources, and secrets remain unchanged.
