# Registry Terminal Attestor v1 — Execution Progress

Updated: 2026-12-22

## Scope and guardrails

- Work is confined to the existing PR #760 branch: `integration/registry-historical-proof-terminal-v2-20261220`.
- No merge, deploy, Main/default-branch mutation, Production mutation, live migration, secret access, key provisioning, or force-push.
- The accepted schema-lineage decision is limited to importing the existing reservation snapshot lineage and moving this PR's future migrations to non-conflicting version numbers.

## Approved schema-lineage decision

The PR #760 branch began at TenantDirectory schema v17. The source of the missing reservation snapshot lineage is split across existing PR history:

- PR #706 introduced schema v18 reservation-time public-key snapshots, columns, snapshot persistence, and historical verification.
- PR #712 hardened that snapshot contract at the SQLite boundary and introduced schema v19 validation of stored snapshots and strict public-only Ed25519 JWK constraints.
- PR #760 must preserve the order v17 → v18 → v19. It must not reuse those version numbers.
- The terminalization plan is renumbered to v20 (append-only scope lifecycle), v21 (terminal ACK receipt), and v22 (Resolution-gated Directory release).

This is a schema-lineage correction, not proof that the Attestor saga is operational.

## Completed edits

- Spec updated to distinguish inherited v18/v19 from terminalization v20/v21/v22.
- Implementation plan updated with source PR lineage and compatibility requirements.
- TenantDirectory source ported with the reviewed v18/v19 migration functions, strict snapshot guard, snapshot creation/read-back on reservation, snapshot integrity verification during historical proof reads, and schema readiness checks.
- Added reservation snapshot persistence and direct-SQL public-JWK bypass regression tests.
- Updated current-schema expectations and historical rollback fixtures to preserve v17/v18 legacy states while ending at schema v19.
- Renamed the ACK rollback test helper from v19 to v21 to avoid collision with inherited schema v19.

## Evidence ledger

- Test-first commit: `62b75a9fbe4d7863d240520221067f5363cc2836` added snapshot/JWK-boundary tests before the source migration commit. Its first workflow attempt was cancelled by subsequent pushes; a rerun was requested, but no valid RED result has yet been confirmed. Do not count this as a completed RED phase.
- Source migration commit: `361f1eeae5fcb9deace9c02edaf45fe0e1cdec60`.
- Subsequent test/fixture alignment commits: `b3651c80987ff527401b2118d0faf66f8fee96c4`, `0be85f78d91154236375a2693883b0aa19d95f7b`, `2ccd834578ae8caa41bc8880326343d6cd08c78b`, `d2f5f9a2482b7999b422a71b844bdb0bc4f8db97`, `d61cb8f52158071655e85534eca08c43fb0d8d46`, `130c01b9a0142113a24eedce408e1f9bcbd979b8`.
- Earlier exact-head workflow runs were superseded/cancelled during the sequence of commits. A final exact-head CI and full-history scan are still required.
- Current branch head must be re-read before any completion claim.

## Remaining verification

- Confirm the focused reservation tests and full Cloud Engineering Connector CI on the exact current PR #760 HEAD.
- Confirm full-history secret scan on the exact same HEAD.
- Inspect migration rollback, legacy-null snapshot, malformed snapshot, private-JWK, unknown-JWK-member, empty-kid, and key-revocation behavior.
- Confirm all schema integrity/readiness paths require v19 before any v20 migration work begins.
- Only after this baseline is verified, start Task 3 (v20) using RED → GREEN → REFACTOR.

## Disposition

**Implementation ported; verification pending. Not merge-ready. Not deployable.**
