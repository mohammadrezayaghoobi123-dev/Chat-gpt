# Phase 03 — Trust-Domain Independence Matrix

**SHA provenance:** Unless a SHA is explicitly listed as current in `LIVE_BRANCH_TOPOLOGY_AND_GATE_RECONCILIATION.md`, every PR/commit SHA in this document is a historical evidence snapshot captured on or before 2026-12-17. Do not treat it as a current branch tip or use it as a base-selection input.

**Status:** BLOCKED — no independently operated Task-effect evidence domain established.

## Assessment dimensions

Independence is assessed across administrative control, credentials, storage, failure domain, and verification policy. Different processes, repositories, service names, keys, or namespaces do not alone prove independence.

| Component pair / boundary | Administrative independence | Credential independence | Storage independence | Failure-domain independence | Policy/code independence | Overall |
|---|---|---|---|---|---|---|
| Executor Gateway ↔ Ledger | Not demonstrated; both are within the inspected Chat-gpt connector architecture | Worker credential and assertion boundaries exist, but do not separate the truth source from the worker's report | Ledger persists authoritative internal state; no external effect evidence store identified | Not demonstrated | Ledger validates identity/state/fencing, not external-effect truth | NOT INDEPENDENT FOR EFFECT PROOF |
| Scheduler ↔ Executor | Separate components and roles; separate operators not demonstrated | Scoped worker identity exists; independent evidence credential absent | No independent effect store established | Not demonstrated | Scheduler controls admission/dispatch; no independent outcome verifier established | PARTIAL ROLE SEPARATION ONLY |
| Ledger ↔ Completion Review | Reviewer provenance is represented; independent administration and evidence acquisition not demonstrated | Separate reviewer assertion exists in source, but trust-owner separation is unproven | Review records reside in Ledger-controlled persistence | Not demonstrated | Review validates submitted evidence/provenance; does not independently observe external effect | NOT QUALIFIED |
| Backend logical Artifact authority ↔ Storage | Proposed as separate logical/physical ownership | Distinct short-lived grants are specified, not operationally verified | Proposed independent byte-storage adapter and read-back | Not demonstrated operationally | Proposed Backend policy plus storage read-back | PROPOSED ONLY |
| TBA ↔ TBFW ↔ Registry Witness | Explicitly separated as protocol roles in ADR | Independent pins/keys are specified; operational custody not demonstrated | Independent monitor checkpoint is specified; provider restore proof not executed | Provider/admin/restore separation not demonstrated | TBFW contract and bounded model exist; provider runtime not qualified | DESIGN ONLY / OPERATIONAL GATES OPEN |
| Task Executor ↔ MBREG1 TBFW | No demonstrated relationship | No Task-effect attestation identity defined | No Task evidence store binding | No shared or independent runtime boundary established | Different protocol purpose | NOT A VALID EVIDENCE QUORUM |

## Required proof before calling a source independent

For each proposed witness or verifier, produce evidence for all of the following:

1. Named administrative owner distinct from the Executor/operator owner.
2. Identity-provider and recovery-admin separation, not merely separate service accounts.
3. Dedicated credentials unavailable to the Executor and its deployment automation.
4. Verifier read-only permissions to the authoritative evidence source.
5. Storage write/delete controls unavailable to the Executor.
6. Backup, restore, retention and deletion authority separated or externally monitored.
7. Independent code/policy release control and pinned verifier policy version.
8. An operational test showing that compromise of the Executor cannot forge, alter, erase, or replay accepted evidence.
9. An operational restore test proving stale snapshots are detected.
10. A documented failure and contradiction policy that produces UNKNOWN/DISPUTED rather than success.

## Correlated-compromise rule

Two attestations do not constitute a quorum if both derive from the same untrusted Executor statement, share the same administrative authority, or depend on the same mutable evidence store.

A signature proves that a key signed a payload. It does not prove that the payload describes a true external event.

A digest proves byte equality relative to the hashed bytes. It does not prove who produced those bytes, where they came from, or whether the referenced object remains immutable.

## Current conclusion

- Executor-to-Ledger identity and authorization controls: present in source, purpose-limited.
- Independent Task-effect evidence: not established.
- Independent artifact provenance: not established.
- Independent administrative/credential/storage/failure-domain separation: not empirically demonstrated.
- MBREG1 TBFW provider independence: explicitly still an operational proof obligation in its candidate PR descriptions.

No existing component may be promoted to Task Evidence Witness solely by renaming, reusing a signing key, or creating another API endpoint.
