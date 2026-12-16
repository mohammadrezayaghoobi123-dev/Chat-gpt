# Phase 03 — Stage 04: Cross-Repository Evidence Contract Matrix

**Disposition:** PARTIAL — exact PR heads and selected pinned contracts/fixtures revalidated; Task-effect evidence remains unqualified.
**Date:** 2026-12-16

## Repository identity boundary

The demonstrated dependency set contains exactly four repositories:

1. `mohammadrezayaghoobi123-dev/Master_Brain`
2. `mohammadrezayaghoobi123-dev/Master-Brain-MCP-Hub`
3. `mohammadrezayaghoobi123-dev/Chat-gpt`
4. `mohammadrezayaghoobi123-dev/master-brain-security-engine`

This agrees with `REPOSITORY_INVENTORY.md` at Master_Brain PR #55 HEAD `396d545a1353417c2661b3af3cffb66dfce7cbd9`. The inventory states that these four repositories are linked by imports, contracts, pinned CI checkouts or shared fixtures. No fifth repository is inferred.

## Live PR identity reconciliation

| Repository | PR | Exact head | Exact base | State | Relevant scope |
|---|---:|---|---|---|---|
| Master_Brain | #55 | `396d545a1353417c2661b3af3cffb66dfce7cbd9` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Repository inventory and cross-repository audit |
| Master_Brain | #21 | `1e693fca2824b90e64d470b5190321a45710c058` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Backend API/data contract candidate |
| Master_Brain | #52 | `d8a823a852fd66ba23a1e9203ec1256aab55b44e` | `489d086d38f46165084c7b6c5bf918be83f9fa0a` | OPEN / DRAFT | Eight-source cross-repository conformance manifest |
| Master-Brain-MCP-Hub | #76 | `3bfbaff21089b09aa425736c17c3e37ad5b5610d` | `b582139d56648601ecb8ac276cc3f5a776038613` | OPEN / DRAFT | Hub Brain API client and contract |
| Chat-gpt | #709 | `a255bc08860769f005c608b82a9752c9598bcf6b` | `f42982c78035b5ae284f4fe905b3df6538554e77` | OPEN / DRAFT | Phase 03 evidence audit; source baseline for Stage 04 analysis is parent commit `9a5255c1633ff5cb436b9dae2cb52cbd5039361f` |
| master-brain-security-engine | #30 | `890af421d10d6ea9a3e3f466c2e3919caf1a9438` | `1b41fe87fed8dc5341140f4c8c7cc38de72db945` | OPEN / DRAFT | MBREG1 Python/JavaScript Witness parity candidate |

These are branch candidates, not merged or deployed production identities.

## Contract reconciliation

### Brain Backend ↔ MCP Hub

| Element | Master_Brain source | Hub source | Assessment |
|---|---|---|---|
| API contract version | PR #21 `CONTRACTS/api_contract.md`, blob `4d2c820c9ca441390d5b9deb6375d66c2bdfe0fe`, version 1.2.0 | PR #76 `CONTRACTS/api_contract.md`, blob `24e36f85139f888220a1d1bb349084a16a7fb576`, version 1.2.0 | CONTRACT VERSION ALIGNED |
| BrainEntry domain | Backend PR #21 `CONTRACTS/data_contract.md`, blob `55ccf9530206c1b4ccaed34a205e64d3babd2558` | Hub PR #76 `CONTRACTS/data_contract.md`, blob `aae9b4b9aec6be9589326a09f463fef20efbc926` | Hub data contract explicitly scopes local Memory/Dedup domain; it is not the Backend PostgreSQL schema |
| Empty-store stats | Backend returns `lastUpdated: null` when empty | Hub expects nullable `lastUpdated` | SOURCE CONTRACT ALIGNED |
| Idempotency | Optional `Idempotency-Key`; same request replay, conflicting reuse 409 | Hub sends deterministic request digest key; treats ambiguous write outcome as UNKNOWN quarantine | SOURCE CONTRACT ALIGNED; no exactly-once claim |
| Semantic search | Backend returns 501 | Hub preserves 501 and forbids fallback | SOURCE CONTRACT ALIGNED |
| Service version | Backend health version 1.0.0 is package/service version | Hub package version 1.1.0; API contract separately 1.2.0 | NOT AN API VERSION CONFLICT |

The Backend API contract explicitly distinguishes service/package version from API contract version. Do not rewrite package versions to 1.2.0. The Hub data contract v1.2.1 describes its own local Memory/Dedup domain and expressly excludes the external Backend storage schema.

The Master_Brain cross-repository matrix records Hub PR #76 integration run `49664210273` as passed against an immutable Backend Main snapshot, including process-restart recovery. That is a pinned integration result, not proof of deployed Backend identity or Production conformance.

### Chat-gpt Task admission and terminalization

At Chat-gpt Stage 04 source baseline `9a5255c1633ff5cb436b9dae2cb52cbd5039361f`:
- `worker.js` exposes `task_submit`, whose documented and returned result is durable intent acceptance only.
- Scheduler processes admission intents and records admission evidence.
- Ledger owns internal Task/Lease state and validates internal receipt consistency.
- Tenant Directory assertions and reservations are control-plane authorization/admission evidence.
- The inspected source set does not establish an external Task runtime, effect-specific system of record, or independent effect observer.

Master_Brain's matrix at PR #55 records the Chat-gpt PR #706 Task Admission and Registry linkage candidate at SHA `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`. That is a different branch snapshot and must not be silently treated as identical to the PR #709 Stage 04 source baseline. The same matrix states that Registry terminalization is not implemented end-to-end and artifact verification remains unavailable/fail-closed.

### Security Engine and MBREG1 / TBFW

Security Engine PR #30 HEAD `890af421d10d6ea9a3e3f466c2e3919caf1a9438` contains Python/JavaScript Witness protocol parity work. Its AT-06 cross-repository sender-authentication contract is explicitly a proposal, not an implemented or production-enabled identity system.

The MBREG1 Witness protocol and TBFW are trust-bundle checkpoint / anti-rollback mechanisms. They are not Task execution witnesses and do not establish that an external Task effect occurred.

### Exact fixture equivalence checks

The Master_Brain PR #52 manifest pins eight source snapshots across the four repositories. Selected fixture copies were fetched at their exact manifest commits and their Git blob SHAs compared:

| Fixture group | Exact source commits | Observed blob SHA | Result |
|---|---|---|---|
| MBREG1 Witness protocol fixture | Chat-gpt `a7e11826759712d753f36623eeb2dbd3c2fd7aa0`; Security Engine `4ac79080344fff75d078b3205f5a05599f29bbda` | `4efd74c8e741aa132eb96e50cc6ee22f4c72cd4f` | BYTE-IDENTICAL |
| TBFW conformance fixture | Master_Brain `eae5594fabd3e9b0eb7a4a7849a3945ec0cb0349`; Chat-gpt `6f5d08af511326c8764a3441056a8a2afdd119f6`; Security Engine `6502b4f9357b65ea8bca5a3be519f99908a118d9` | `5ce1396b8aa62973e82401319a97c00b020fb636` | BYTE-IDENTICAL |
| TBFW schema | Same three TBFW source commits | `5030075e188a89639510715489769134c020df69` | BYTE-IDENTICAL |
| TBFW source manifest | Chat-gpt `6f5d08af511326c8764a3441056a8a2afdd119f6`; Security Engine `6502b4f9357b65ea8bca5a3be519f99908a118d9` | `17a515b1b3025b8f02c0f89ecf6133b22b7253af` | BYTE-IDENTICAL |

The TBFW fixture declares `SPECIFIED_NOT_EXECUTED` and 24 vectors. Byte identity proves fixture-copy equality only; it does not prove that the vectors ran, that a production witness exists, or that a Task effect was observed.

## Cross-repository CI limitation

Master_Brain PR #52 cross-repository conformance workflow run `49773842736` previously failed its explicit private Security Engine read-access preflight because GitHub Actions did not receive a usable `CROSS_REPO_READ_TOKEN`; downstream private checkouts and verifier jobs were skipped. Direct GitHub connector reads succeeded in this Stage 04 pass, but do not repair that CI credential boundary. Do not expose or request a token in this document.

## Final compatibility and trust conclusions

- Backend API v1.2.0 and Hub API v1.2.0 are source-contract aligned for the inspected fields and behaviors; deployment identity remains UNKNOWN.
- Hub Data Contract v1.2.1 is a separate local Memory/Dedup contract, not a competing Backend schema.
- The four-repository manifest and selected MBREG1/TBFW fixture copies are source-pinned; the selected fixture blobs are byte-identical.
- Security Engine Witness parity and TBFW are different trust purposes from Task-effect observation.
- No cross-repository artifact, signature, fixture, or internal receipt supplies a qualified independent Task-effect witness.
- No trusted Task Terminal Receipt, Directory Terminal ACK, Registry resolution, or Scope Lock release is authorized by these findings.
