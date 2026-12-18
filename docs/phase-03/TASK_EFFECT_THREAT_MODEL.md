# Phase 03 — Stage 04: Task-Effect Threat Model

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

**Disposition:** ANALYTICALLY ASSESSED / EXPERIMENTAL EFFECT-PROVIDER TESTS BLOCKED
**Inspection baseline:** Chat-gpt `9a5255c1633ff5cb436b9dae2cb52cbd5039361f`
**Date:** 2026-12-16

## Threat boundary

The inspected candidate proves intake authorization, internal admission, Task/Lease state and selected control-plane assertions. It does not establish an independent observer of an external Task effect. The following table distinguishes source-visible controls from untested or unavailable effect-proof guarantees.

## Adversarial scenarios

| ID | Threat | Existing bounded control | Missing proof / expected disposition | Result |
|---|---|---|---|---|
| T01 | Forged Executor success | No accepted external success witness identified | Reject as unverified; terminal state must not be trusted | BLOCKED — no effect verifier |
| T02 | Forged/substituted artifact digest | Intake and selected code paths validate digest shape/canonical claims | Content/provenance/read-back verification is not established | BLOCKED |
| T03 | Cross-tenant replay | Tenant and project bindings exist in intake, Ledger and Directory contracts | No independent effect evidence to test end-to-end binding | PARTIAL |
| T04 | Cross-task replay | Task identifiers are checked in internal contracts | No effect-provider operation binding | PARTIAL |
| T05 | Cross-attempt replay | Lease generations and fencing exist in control-plane paths | No external effect attempt identity observed by independent source | BLOCKED |
| T06 | Stale Lease / Claim | Internal lease and generation controls exist | Effect source must reject stale claim at observation time | PARTIAL |
| T07 | Duplicate execution attempts | Admission idempotency and queue leases exist | No effect-specific idempotency / duplicate side-effect proof | BLOCKED |
| T08 | Partial external execution | No external runtime/effect adapter identified | Must produce UNKNOWN/DISPUTED, never success by inference | BLOCKED |
| T09 | External success followed by internal persistence failure | Internal state is persisted in Ledger/queue | No independent reconciliation source for actual external effect | BLOCKED |
| T10 | Internal success without external effect | Ledger and Scheduler records are internal control-plane evidence | Must not count as external completion | CONTROL RULE IDENTIFIED; NOT EXPERIMENTALLY VERIFIED |
| T11 | Evidence deletion / storage rollback | Internal immutable triggers exist for selected records | No independent external evidence store or restore proof | BLOCKED |
| T12 | Executor compromise | Scoped credentials and assertions constrain requests | No separate observer/credential domain shown | BLOCKED |
| T13 | Ledger compromise | Ledger validates internal state and signatures | No independent effect source outside Ledger | BLOCKED |
| T14 | Verifier compromise | No operational effect verifier identified | Independent policy/code/admin boundary absent | BLOCKED |
| T15 | Shared credential/admin compromise | Existing role distinctions are present | Independent owner and recovery boundary not evidenced | BLOCKED |
| T16 | Conflicting observations | Architecture requires UNKNOWN/DISPUTED | No effect-provider quorum/contradiction implementation established | BLOCKED |
| T17 | Delayed/replayed evidence | Reconciliation evidence has bounded time validity | No Task-effect evidence freshness/replay protocol | BLOCKED |
| T18 | Revoked/unknown key status | Some existing key policies fail closed | No Task-effect witness key policy or independent custody established | NOT APPLICABLE TO CURRENT EFFECT PATH / FUTURE GATE |
| T19 | Provider outage and recovery | Scheduler catches dependency errors and releases retryable intent for admission processing | No external effect provider to reconcile after outage | BLOCKED |
| T20 | Claim replacement during verification | Internal fencing/claim generation concepts exist | No independent verifier bound to current claim at effect observation | BLOCKED |

## Correlated-compromise rule

Two records are not a quorum if they derive from the same Executor assertion, share a mutable Ledger-controlled persistence domain, or are administered by the same compromised principal. Signatures authenticate a statement's origin; they do not prove the external event described by that statement.

## Verification status

This is a source-based threat assessment. No new executable adversarial tests were run as part of this document commit. Existing unit tests for admission, Ledger, Directory and reconciliation are not equivalent to tests against an independent external-effect provider.

No claim of experimental verification is made.

## Required future tests

Once an effect source and verifier are selected, implement negative tests for forged evidence, wrong tenant/task/attempt/claim, stale lease, duplicate operation, digest substitution, evidence deletion, storage rollback, provider outage, delayed delivery, conflicting observations, key revocation, and Executor compromise. The test harness must cross the actual provider/verifier boundary; mocks may test parser logic but cannot prove operational independence.
