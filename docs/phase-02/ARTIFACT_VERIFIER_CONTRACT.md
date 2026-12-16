# Artifact Verifier Contract — Phase 02

**Status:** Fail-closed behavior observed; independent Artifact Verifier NOT IMPLEMENTED / UNVERIFIED.

## 1. Current safety behavior

The inspected Ledger path preserves `ARTIFACT_VERIFICATION_UNAVAILABLE` when verifier infrastructure is unavailable. This must remain a hard block. A Task evidence digest or Completion Review receipt is not equivalent to artifact authenticity or provenance verification.

## 2. Required binding

A future signed verification result must bind:
- immutable artifact reference and immutable storage object/version identity;
- content digest and digest algorithm;
- tenant, project, task, operation, and admission identities;
- producer/executor identity and source commit/build provenance;
- verifier service identity, verifier key ID/version, and policy version;
- verification result, timestamp, and verifier receipt ID;
- canonical payload digest and signature, where required by approved trust architecture.

## 3. Required negative tests

Missing artifact, foreign tenant, wrong project/task, wrong digest, mutable/replaced object, unavailable verifier, unknown/revoked key, malformed signature, stale receipt, replay across tasks, and verifier/producer same-trust-domain substitution must all fail closed.

## 4. Trust-boundary requirement

Repository audit evidence found no implemented Artifact Service or independently operated external-effect verifier in the inspected Cloud Engineering Connector tree. Existing Scheduler/Executor assertions, completion-review identity, Directory reservation signer, and admission signers have different purposes and cannot be relabeled as artifact verifiers.

## 5. Operational rule

Until an approved verifier, immutable storage identity, trust-domain separation, and exact-SHA integration tests exist, keep artifact-dependent completion blocked. Preserve `ARTIFACT_VERIFICATION_UNAVAILABLE`; do not synthesize success.
