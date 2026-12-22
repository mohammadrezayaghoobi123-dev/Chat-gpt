# Registry Terminal Attestor v1 — Execution Progress

Updated: 2026-12-22

## Scope and guardrails

- Work is confined to the existing PR #760 branch: integration/registry-historical-proof-terminal-v2-20261220.
- No merge, deploy, Main/default-branch mutation, Production mutation, live migration, secret access, key provisioning, or force-push.
- The accepted schema-lineage decision is limited to importing the existing reservation snapshot lineage and moving this PR's future migrations to non-conflicting version numbers.

## Approved schema-lineage decision

The PR #760 branch began at TenantDirectory schema v17. The source of the missing reservation snapshot lineage is split across existing PR history:

- PR #706 introduced schema v18 reservation-time public-key snapshots, columns, snapshot persistence, and historical verification.
- PR #712 hardened that snapshot contract at the SQLite boundary and introduced schema v19 validation of stored snapshots and strict public-only Ed25519 JWK constraints.
- PR #760 preserves the order v17 → v18 → v19.
- The terminalization migrations are v20 (append-only scope lifecycle), v21 (terminal ACK receipt), and v22 (Resolution-gated Directory release).

This is a schema-lineage correction, not proof that the Attestor saga is operational.

## Implementation state established by source inspection

### v18/v19 — reservation-key snapshot lineage

- TenantDirectory contains the v18 and v19 migration functions.
- The v18 migration requires a verified v17 predecessor and adds the paired reservation snapshot columns and insert guard.
- The v19 migration requires v18 and validates persisted snapshots, while preserving legacy rows that have no historical snapshot rather than fabricating evidence.
- Reservation snapshot creation/read-back and historical reservation proof validation are present in the inspected source.
- Focused and full exact-head verification remains pending; source presence alone is not a pass.

### v20 — append-only scope-lock lifecycle

- applyTenantDirectoryRegistrySchemaMigrationV20 exists in identity/tenant-directory.js and requires schema v19.
- It creates append-only scope-lock lifecycle events and an active-lock projection, installs integrity guards, and backfills legacy locks only after checking their correspondence with immutable operation roots.
- ensureSchema() invokes v18, v19, and v20 in order; ping() reports schema v20 and lifecycle integrity.
- tenant-directory-registry-operation.test.js contains v20 rollback, backfill, orphan/duplicate legacy-lock, and direct-unlock rejection coverage.
- These are source/test-presence observations only. Exact-current-HEAD test execution and full-history scan are still required.

### v21 — Directory terminal ACK

**Not implemented in the inspected source.**

- tenant-registry.js calls directory.recordRegistryTerminalAcknowledgement(...) after verifying the Attestor assertion.
- identity/tenant-directory.js does not define recordRegistryTerminalAcknowledgement.
- identity/tenant-directory-adapter.js does not expose that method.
- TenantDirectory's migration sequence ends at v20; no v21 migration function or tenant_directory_registry_terminal_ack_receipts table was found.
- The test helper rewindRegistryTerminalAckV21 only drops a table/triggers if present and removes migration marker 21. Its existence is not evidence that the v21 migration or ACK behavior exists.
- The current getRegistryOperationReceipt still returns terminal: false and sourceLedgerReceiptDigest: null for the acceptance receipt.
- Consequently, the live code path reaches DIRECTORY_ACK_UNAVAILABLE and cannot complete Directory ACK through the expected interface.

### v22 — Resolution-gated Directory release

**Not implemented or verified in the inspected source.**

- The architecture requires Directory to read a durable TenantRegistry Resolution receipt, append a RELEASED scope-lock event, and remove only the active projection in the same transaction.
- No v22 migration or complete Directory release API/adapter path was found in the inspected source.
- Do not infer v22 readiness from the v20 release-event schema or test-only rewind helpers.

## Cross-component integration mismatch

- The Registry Terminal Attestor specification requires the sequence: Attestor assertion → Directory ACK → TenantRegistry Resolution → Directory lock release.
- TenantRegistry already attempts the ACK call, but the Directory implementation and adapter do not provide it.
- Directory acceptance remains intentionally non-terminal; it must not be reinterpreted as a terminal receipt.
- The independent Attestor issuance registry and assertion code do not substitute for a persisted Directory ACK or TenantRegistry Resolution receipt.
- This is a blocking interface/schema gap, not a reason to weaken validation or release either lock.

## Evidence ledger

- Test-first commit: 62b75a9fbe4d7863d240520221067f5363cc2836 added snapshot/JWK-boundary tests before the source migration commit. Its first workflow attempt was cancelled by subsequent pushes; a rerun was requested, but no valid RED result has yet been confirmed. Do not count this as a completed RED phase.
- Source migration commit: 361f1eeae5fcb9deace9c02edaf45fe0e1cdec60.
- Subsequent test/fixture alignment commits: b3651c80987ff527401b2118d0faf66f8fee96c4, 0be85f78d91154236375a2693883b0aa19d95f7b, 2ccd834578ae8caa41bc8880326343d6cd08c78b, d2f5f9a2482b7999b422a71b844bdb0bc4f8db97, d61cb8f52158071655e85534eca08c43fb0d8d46, 130c01b9a0142113a24eedce408e1f9bcbd979b8.
- The source inspection in this update confirms v20 is present, correcting the earlier stale progress statement that v20 work had not yet started.
- Exact current branch HEAD, exact-head CI, and full-history secret scan must be re-read before any completion claim. The Remote Arc Windows device is currently offline/stale, so no local test run is claimed.

## Remaining work — ordered and gated

1. Re-establish a clean, isolated local worktree when Remote Arc is online; first inspect whether any prior clone/worktree exists. Do not use dirty worktrees as a base without reconciling their changes.
2. Verify v18/v19/v20 migration rollback, legacy-null snapshots, malformed snapshots, public-only JWK enforcement, trigger integrity, scope-lock backfill, and v20 crash/eviction behavior on the exact current branch HEAD.
3. Run focused TenantDirectory tests, full Cloud Engineering Connector CI, static checks, dependency audit, Wrangler dry runs, and full-history secret scan on that same exact HEAD. Record run IDs and commit SHA.
4. Before implementing v21/v22, resolve and record the G0/G1 policy decisions already required by the architecture: administrative independence of Attestor, independent key custody, assertion TTL/clock-skew policy, verify-only grace/revocation behavior, replay/idempotency semantics, and source Ledger digest binding. No code may self-approve these trust assumptions.
5. Implement v21 test-first: append-only ACK receipt, strict SQLite insert guards, exact assertion/scope/digest validation, and atomic ACK receipt + revision-2 event + LEASED → ACKNOWLEDGED transition. Add the Directory method and adapter interface; preserve getRegistryOperationReceipt as read-only and nonterminal until the ACK transaction commits.
6. Implement v22 test-first: Directory reads TenantRegistry's authoritative Resolution receipt, verifies exact tenant/project/task/operation and source digests, then atomically appends RELEASED and removes only the active-lock projection. Preserve historical events and fail closed on timeout, missing receipt, mismatch, or replay.
7. Add crash/retry, duplicate ACK, conflicting evidence digest, revoked/expired key, cross-tenant, cross-project, and lock-release recovery tests. A committed Registry Resolution must remain recoverable if Directory release fails.
8. Update this progress ledger after each verified atomic step; distinguish source presence, test execution, CI pass, and live operational proof.

## Disposition

**v18/v19 source port present; v20 source and tests present but exact-head verification pending; v21 ACK missing; v22 release missing/unverified. Not merge-ready. Not deployable. No Main/Production changes.**


## Cross-PR trust-boundary integration status — 2026-12-22

The Attestor trust boundary is being hardened in stacked Draft PRs. These source-level changes are not live Cloudflare configuration evidence.

### PR #771 — Attestor to source Evidence Gateway

- Exact recorded head: 8360575deace0629cdc76695c3c36d381cbfc4da.
- Adds cryptographic RS256 Cloudflare Access Service Auth JWT verification for the Attestor-to-Gateway direction, including issuer, audience, principal, time claims, JWKS constraints, and fail-closed behavior.
- Connector CI run 50697120771: SUCCESS.
- Full History Secret Scan run 50697120751: SUCCESS.
- SonarCloud Quality Gate: PASS; reported 0 new issues, 0 security hotspots, 0.0% new-code duplication.
- Staging smoke skipped. Access application/policy, custom hostname/route, runtime variables, and token custody remain unprovisioned/unverified.

### PR #772 — TenantRegistry to Attestor ingress

- Exact recorded head: 57cebedcfd23ca9e90da2a09f5d3e40a3f6ae55f.
- Extracts the shared Cloudflare Access JWT verifier and applies it to Attestor ingress; tests reject forged assertions before any evidence fetch.
- Connector CI run 50698425467: SUCCESS.
- Full History Secret Scan run 50698424697: SUCCESS.
- SonarCloud Quality Gate: FAIL in the latest available PR comment due to 10.2% duplication on new code (required <=3%). This is an unresolved quality gate, not a pass.
- Staging smoke skipped. Access application/policy, Attestor custom hostname/route, runtime verifier variables, and live cross-account requests remain unprovisioned/unverified.

### Cross-PR operational boundary

- PR #772 is stacked on PR #771; PR #771 is stacked on PR #760. All remain Draft/open/unmerged in the evidence reviewed.
- The accessible Cloudflare identity previously returned one account, zero zones, Access not enabled, and zero custom Worker domains. The intended separate Attestor account was not visible to that connector identity. This does not prove that no second account exists; it means independent administration and key custody are not evidenced.
- Therefore code-level JWT validation in PR #771/#772 does not establish edge-enforced Access, service-token custody, Attestor reachability, or a live two-way request path.
- Do not provision guessed values, disable workers.dev, create routes/domains, or deploy until the intended independent account, administrator, zone/domain, Access policies, and distinct service-token custody are verifiably available.

## Current quality-gate disposition

- PR #760 latest available SonarCloud PR comment reports 5.7% duplication on new code and D Reliability rating. The exact commit binding of that comment to documentation reconciliation commit 8be8f01fc1f55e585766621205e1813c7eb57b4f was not retrieved; treat the PR Quality Gate as unresolved, not passed.
- PR #772 SonarCloud Quality Gate failure at 10.2% duplication is explicitly unresolved.
- PR #760 exact documentation commit 8be8f01fc1f55e585766621205e1813c7eb57b4f passed Connector CI run 51056710434 and Full History Secret Scan run 51056710438. These results apply only to that immutable commit; a later documentation commit requires new exact-head verification.
