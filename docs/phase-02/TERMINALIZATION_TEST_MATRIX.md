# Terminalization Test Matrix — Phase 02

**Status:** Existing tests partially cover local components; full proof-chain matrix is NOT IMPLEMENTED.

## 1. Executed exact-SHA baseline

Chat-gpt PR #706 head `d2475e6d2bc2573cf324f2d2c43f273bd490ea07`:
- Cloud Engineering Connector CI run `49670713213`: 333 Node tests passed; 47 Vitest files / 475 tests passed; Platform Admission Signer 10 tests passed; Platform Admission Scheduler 10 tests passed. Total reported: 828 passed, 0 failed across these reported groups.
- Full History Secret Scan run `49670713281`: success; log reports 9,705 commits scanned and no leaks. Allowlist necessity remains UNKNOWN / NOT RUN.
- Post-deploy staging smoke: SKIPPED.
- These results apply only to PR #706's exact SHA, not the new Phase 02 branch.

## 2. Existing relevant tests

- TenantDirectory reservation assertion: signature forgery, scope digest substitution, revoked/malformed key, private-key misuse, historical verify-only interval, and live active-key-only behavior.
- TenantDirectory reservation Durable Object: historical proof read after lease expiry; verify-only historical key behavior; outbox reclaim/fencing behavior.
- TenantRegistry permit admission: non-terminal Directory state retains lock; digest mismatch retains lock; non-COMPLETED terminal state remains held; local resolution replay behavior.
- Ledger: lease concurrency/recovery, admission atomic receipt, idempotency scope, cross-tenant API, outbox fencing, eviction recovery.
- Important limitation: TenantRegistry's positive release test injects a synthetic Ledger v2 receipt and a synthetic Directory terminal status. It does not run the real Ledger and Directory producers as a cross-service chain.

## 3. Phase 02 RED-first test

File: `cloud-engineering-connector/cloudflare-test/tenant-registry-permit-admission.test.js`.  
Change ID: `P2-REG-RED-001`.  
Commit: `7e2799e1c0f66597af501505c42a4964e66e25eb`.

The new test supplies a legacy terminal status but no distinct Directory Terminal ACK and expects the Scope Lock to remain held. It is expected to fail against the current resolver because the resolver accepts the legacy aggregate status. The exact Phase 02 CI result must be checked after the branch head is finalized.

## 4. Coverage classification

| Test family | Status |
|---|---|
| Reservation assertion cryptography | Executed/pass on PR #706 SHA |
| Historical reservation after lease expiry | Executed/pass on PR #706 SHA |
| TenantRegistry local transaction/replay tests | Executed/pass on PR #706 SHA; synthetic producers |
| Distinct signed Ledger Terminal Receipt | NOT IMPLEMENTED |
| Distinct signed Directory Terminal ACK | NOT IMPLEMENTED |
| Real producer-to-consumer proof chain | NOT EXECUTED |
| Stale worker terminal receipt issuance | NOT IMPLEMENTED |
| Terminal receipt replay/conflict | NOT IMPLEMENTED |
| Directory inbox dedup/recovery | NOT IMPLEMENTED |
| Cross-service crash/restart recovery | NOT EXECUTED |
| Artifact authenticity/provenance verifier | NOT IMPLEMENTED |
| Independent operational witness | BLOCKED |
| Phase 02 RED test | Pending exact-head CI at doc authoring time |

## 5. Classification rule

Executed PASS, executed FAIL, SKIPPED, NOT IMPLEMENTED, and NOT EXECUTABLE must remain separate. A skipped or mocked test never proves an end-to-end producer/consumer contract.
