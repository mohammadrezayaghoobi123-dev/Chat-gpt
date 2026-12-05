# OpenClaw Executor Ledger Contract — Hostile Test Plan

**Status:** planned coverage, not a completed end-to-end test report. The current candidate has 11 Gateway-focused tests and 5 Durable Object owner-path tests; these do not prove the full 20-case cross-repository runtime contract. OpenClaw runtime polling, lease-controller and tool-boundary integration are not implemented in this candidate.

Run against the real Orchestrator Ledger owner methods, with deterministic Durable Object tests.

| ID | Attack / race | Expected |
| --- | --- | --- |
| OEC-01 | Wrong worker assertion subject | `AUTHENTICATED_WORKER_REQUIRED` |
| OEC-02 | Worker assertion operation replay | Replay JTI rejected |
| OEC-03 | Tenant A assertion targets Tenant B Task | Denied; no foreign Task disclosure |
| OEC-04 | Project mismatch | Denied |
| OEC-05 | Duplicate same claimOperationId after lost response | Exact active receipt only |
| OEC-06 | Same Task, new claimOperationId while active lease | No second lease |
| OEC-07 | Claim receipt has reconciliationRequired=true | OpenClaw does not start |
| OEC-08 | Lease expires before renewal | Renew denied; OpenClaw aborts |
| OEC-09 | Lease generation N renewed after N+1 | Fence mismatch |
| OEC-10 | Release with stale generation | New owner's lease unchanged |
| OEC-11 | Transition with stale generation | Task and Outbox unchanged |
| OEC-12 | Transition expected version/state mismatch | No Task/Outbox mutation |
| OEC-13 | Lost claim response | UNKNOWN; same operation may be reconciled, no new claim ID |
| OEC-14 | Lost renewal response | Read-only reconcile current generation; no generation guess |
| OEC-15 | Ledger unavailable | No local/offline admission |
| OEC-16 | Forged public request includes workerId/workerAssertion | Host adapter ignores/strips both |
| OEC-17 | Audit collection disabled | Authorization remains identical |
| OEC-18 | Tool starts after local lease authority closes | Tool denied before side effect |
| OEC-19 | Task result settles after generation supersession | Ledger rejects stale settlement |
| OEC-20 | Repeated idempotent side effect after ambiguous result | No duplicate external effect; UNKNOWN until reconciled |

Evidence must include exact base/head SHA, real owner-path tests, negative assertions on persisted SQL state, and CI runs on the final head. Mock-only adapter tests do not prove Ledger fencing.
