# Agent Identity Proof Gap — 2026-12-23

## Status

**Confirmed source-level integration gap; Agent mutation routes fail closed.**

This audit records why the private Orchestrator Runtime does not currently accept Agent-scoped Ledger mutations. It is not evidence that the full deployment or external-caller inventory is complete.

## Evidence

1. The public Cloud Engineering Connector authenticates its shared bearer as the service principal `service:shared-mcp-bearer`. This proves service authentication, not an individual Agent identity.
2. The separate Cloud Agent Worker has an `AGENT_USER_KEYS` registry and binds each authenticated user principal to a session Durable Object using a session capability. This is a useful existing principal/session identity foundation, but it does not yet issue or validate a cryptographic identity for a distinct Agent worker instance, nor does the Cloud Agent Worker currently call the Orchestrator Runtime.
3. The Runtime caller assertion binds a caller principal ID, role, operation, canonical request digest, issue/expiry time, and JTI.
4. Before the fail-closed change, the Agent authorization rule checked that `input.workerId` equaled the signed `caller.principalId`. However, every holder of the same Agent HMAC key could mint an assertion naming any Agent ID. Equality between two values in one caller-controlled signed assertion is not independent proof of the Agent's identity.
5. A regression test demonstrated that a holder of the shared Agent key could name a victim Agent and reach the Ledger path before the guard.
6. The Runtime now rejects every Agent-scoped mutation with `agent_identity_provider_unavailable` (HTTP 503) after caller-assertion authentication and before capability minting or any Ledger call. A regression test confirms zero Ledger calls.

## Security decision

Do not distribute a shared Agent signing key and do not infer Agent identity from `workerId`, Task input, tenant membership, or the shared MCP bearer.

The Cloud Agent's current user-principal registry and session capability are not interchangeable with an Agent execution identity. Tenant Directory membership and project-policy records authorize a principal after it is known; they are not, by themselves, proof that the caller is that principal.

Agent-scoped Ledger writes remain unavailable until an independent, verifiable per-Agent identity proof is integrated end-to-end from the Agent runtime to the private Orchestrator Runtime.

## Ledger capability key-separation correction

A second security review found that the first Runtime implementation used HMAC for Runtime-to-Ledger capabilities while the `OrchestratorLedger` Durable Object remained owned by the public MCP Worker. Cloudflare documents that a Durable Object constructor receives the environment bindings associated with the Worker that uploaded/owns the class. Because HMAC uses the same key for signing and verification, placing that key in the owner Worker's environment would also make it available to the public Worker code. This would undermine the intended exclusive signing authority.

The implementation is being changed to asymmetric Ed25519 capabilities:
- Runtime holds the Ed25519 private JWK set in `ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS`; this secret is not configured on the public MCP Worker.
- The Ledger owner Worker receives only `ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS`, a non-secret public JWK set.
- The Ledger verifier rejects any public-key JWK containing a private `d` field.
- Orchestrator capabilities use token format `v4`; the previous HMAC Orchestrator verification path is disabled.
- Runtime signing and Ledger verification keys are tested separately, including wrong-key, private-key-in-public-set, public-key-signing, delegated-actor substitution, and unscoped Task operation rejection.

This is source-level configuration only. No private/public keys have been provisioned to Cloudflare and no Worker has been deployed. The key values and rotation ceremony remain unconfigured.

References: [Cloudflare Durable Objects environment bindings](https://developers.cloudflare.com/durable-objects/get-started/) and [Cloudflare Workers Web Crypto supported algorithms](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).

## Remaining Owner-command key-custody blocker

The separate Owner command proof still uses HMAC in `orchestrator-owner-assertion.js` and is verified by the Ledger Durable Object using `LEDGER_OWNER_ASSERTION_KEYS`. Because the Ledger class is still owned by the public MCP Worker, provisioning that HMAC verification secret on the owner Worker would also make it available to the public Worker code. The new Ed25519 Runtime capability prevents the public Worker from directly minting Ledger write capabilities, but it does not by itself make the independent Owner proof unforgeable by that same public Worker if it also receives the Owner assertion key.

Therefore:
- `LEDGER_OWNER_ASSERTION_KEYS` is not provisioned.
- Owner-command caller integration remains disabled/not connected end-to-end.
- Before enabling Owner commands, move the Owner proof to an asymmetric or independently verified GitHub webhook proof whose private/signature-verification authority is not shared with the public MCP Worker.
- Do not claim Owner-command end-to-end readiness from the current source-level Runtime tests.

## Re-enable acceptance criteria

A future change must satisfy every item below before enabling Agent operations:

1. Each Agent execution identity has a distinct credential or public-key identity that cannot be used to mint assertions for another Agent.
2. The Runtime validates the credential against a trusted issuer/registry and checks issuer, audience, principal binding, allowed operation, expiry, and replay identifier.
3. The authenticated principal—not a caller-supplied field—determines `workerId` and the delegated `actorId` in the Ledger capability.
4. Tenant membership and project policy are checked for the authenticated principal and exact Task scope before capability minting.
5. Revocation and key rotation are defined, testable, and fail closed.
6. Negative tests cover cross-Agent impersonation, cross-tenant scope, replay, expired credentials, revoked credentials, and mismatched Task/lease scope.
7. Positive tests prove legitimate Agent operations preserve original Agent attribution in messages and audit records.
8. The complete CI, Sonar, secret-scan, coverage, and deployment-topology evidence is reviewed on the exact candidate commit.

## Current verification and limitations

- Latest completed Connector CI on head `d53ea0bd4d7a4a2081963f862ed997f677450745`: 31 test files / 229 tests passed; npm audit found 0 vulnerabilities; JavaScript syntax and Wrangler configuration checks passed.
- SonarCloud Quality Gate on that head: PASS; 0 new issues, 0 accepted issues, 0 security hotspots, 2.0% duplicated lines. New-code coverage remains 0.0%; coverage reporting is not wired, so no coverage percentage is claimed.
- Gitleaks Allowlist Integrity: PASS on the current head. Gitleaks PR-diff/all-fetched-refs and full-history scans were still in progress at the time of this audit update.
- The last completed full-history Gitleaks baseline on an earlier head reported 11,002 commits scanned with no findings under the current exact-line allowlist configuration. The independent Git object inventory reports 11,381 reachable commits, and the separate merge-resolution scanner covered all 263 merge revisions (262 two-parent merges plus one conservative octopus scan). After accounting for those 263 merge revisions, 116 non-merge commits remain unreconciled against the Gitleaks count. This is an open coverage-reconciliation blocker; do not treat the baseline as proof of fully reconciled commit coverage.
- The 17 historical findings were adjudicated as non-credentials and added as exact exceptions pinned to full commit SHA, file path, rule ID, and anchored full-line regex. No broad path/range suppression was added. The separate allowlist-necessity proof remains **UNKNOWN / NOT RUN** because the reviewed 16-scan legacy matrix and independent full-coordinate oracle are not implemented.
- Runtime-to-Ledger HMAC was replaced in the candidate branch by Ed25519 v4: private signing JWK only in Runtime, public verification JWK only in the Ledger owner Worker. No key material has been provisioned and no Worker has been deployed.
- Agent-scoped mutation operations fail closed until a distinct per-Agent execution identity is integrated. The Cloud Agent's current user-principal/session registry is not yet a per-Agent execution identity and does not call Runtime.
- Owner-command proof still uses HMAC. The Runtime fails closed with `owner_proof_provider_unavailable`; `LEDGER_OWNER_ASSERTION_KEYS` is intentionally not provisioned pending independent/asymmetric proof key custody.
- The connected Cloudflare account's inspected Staging Worker does not yet expose the approved Runtime topology; the private Runtime is not deployed, and no secret binding was provisioned.
- This PR remains draft and has not been merged or deployed. Main, Production, live Cloudflare resources, and secrets remain unchanged.
