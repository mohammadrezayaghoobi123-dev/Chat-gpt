# Platform Admission → Completion Evidence Hostile Audit

- Evidence ID: MB-SEC-ADMISSION-COMPLETION-002
- Snapshot: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- PR: #610
- Exact audited head: `6670613c83dfce7fa6c00e0c0db62d62b7fa0a96`
- Status: **Finding A remediated at source/test level; Findings B and C remain open; service/runtime parity remains unproven**
- Safety: isolated Draft branch only; no Main update, merge, deployment, live migration, secret access, or Cloudflare mutation.

## 1. Scope and method

This audit pins one exact PR #610 head and compares it with its exact PR #605 parent and the separate PR #608 candidate.

Reviewed:
- `orchestrator-admission.js` and `test/platform-admission-issuer.test.js`;
- `orchestrator-ledger.js`, including Admission, Lease renewal, and Completion Review boundaries;
- TenantDirectory reservation/permit code and its exact parent blobs;
- the candidate-only `orchestrator-completion-evidence.js` and its review-submission tests at PR #608 head `a41ff5ddc838ec29b89312198a7066c3091adc9e`;
- Worker/Wrangler bindings in the current branch and candidate;
- the accessible `Master_Brain` PostgreSQL BrainEntry backend and `Master-Brain-MCP-Hub` client contracts.

This is source-level evidence only. No live Cloudflare Worker, secret, bucket, database instance, artifact object, or production signer runtime was accessed.

## 2. Finding A — caller-controlled proof verification time

**Disposition: Remediated in current PR #610 source and regression tests; deployable signer runtime is still an integration gate.**

At the audited head:
- `verifyPlatformAdmissionProofsAt(proofs, expected, trustedNowMs)` takes time only from its private trusted-time argument.
- The public `verifyPlatformAdmissionProofs(proofs, expected)` samples the host clock internally.
- `createTaskAdmissionGrant` samples the host clock internally before verifying Scheduler and Directory proofs and checks the resulting Grant against the host clock again.
- Caller-provided `expected.nowMs` or `proofs.nowMs` cannot supply trusted verification time.

The regression test now distinguishes the two intended rejection paths:
- Future-dated Scheduler/Directory proof with caller `expected.nowMs` fails at `scheduler-signature`, proving validity is checked against host time.
- Injected `proofs.nowMs` fails at `proof-context`, proving the unsupported field is rejected before proof verification.

The test suite and CI passed on this exact head. However, the child Scheduler, Directory Policy Signer, and Platform Admission Signer implementations/configurations from PR #608 are not all part of PR #610. Therefore, the source-level verifier repair does not prove a complete deployed invocation boundary or Staging runtime parity.

## 3. Finding B — Completion Evidence is not independently verified against artifact bytes

**Severity: Critical for any claim that COMPLETED means independently verified artifact evidence. Status: OPEN.**

The current PR #610 changed-file set does not include `orchestrator-completion-evidence.js` or the candidate Completion Review submission test file. Those are present in the separate PR #608 candidate, not in the current PR #610 head.

The candidate verifier at PR #608 head `a41ff5ddc838ec29b89312198a7066c3091adc9e` verifies a signed envelope and binds:
- tenant, project, task and review-request identifiers;
- evidence ID, purpose, audience and issuer;
- source locator and claimed content digest;
- issue/expiry time and Ed25519 signature.

It does **not** retrieve artifact bytes, verify an immutable object version, compare byte length, or recompute the digest from the stored bytes. The candidate test fixture signs a locator of the form `sha256:<request digest>`; it does not create an object and read it back.

The current Ledger path also accepts `evidenceDigest` as a Worker input at review start. It later compares the signed claim to the stored request digest and reads persisted Ledger rows back. That verifies consistency of the digest string across records, not correspondence between the digest and artifact bytes.

### Existing-backend investigation

The accessible `Master_Brain` backend exposes BrainEntry JSON persistence over PostgreSQL:
- `brain_entries.content` is text;
- `source` and `metadata` are JSONB;
- API routes create/read/search BrainEntry records;
- no artifact byte upload, immutable object version, or binary read-back endpoint is defined in its inspected API, SQL schema, or runtime.

The `Master-Brain-MCP-Hub` repository is a BrainEntry client and does not provide an artifact object store. The current Worker Wrangler profiles also do not declare an artifact bucket binding. The static CTP Evidence Lab explicitly does not fetch or independently verify sources and is not an operational artifact backend.

**Conclusion:** No authoritative artifact byte-storage/read-back contract was found in the inspected application repositories. This is not a claim that no such service exists anywhere; it remains UNKNOWN until an authoritative provider and environment are identified.

### Required repair / proof

1. Identify and authorize the authoritative artifact backend; do not invent a provider or treat a content-addressed locator as proof.
2. Define a versioned immutable Evidence Manifest binding tenant, project, task, commit SHA, object locator, immutable object version, byte length, media type, digest algorithm and digest.
3. Add a server-side storage adapter that retrieves the exact immutable object version and returns its bytes and trusted metadata.
4. Recompute the digest from retrieved bytes and compare it with the manifest; reject missing, changed, cross-tenant, oversized, unversioned or unreadable objects.
5. Bind the verified manifest and read-back receipt to the Review Request, Reviewer Assertion, immutable Completion Review Receipt, Task transition evidence and Outbox.
6. Add RED-first negative tests for missing object, altered bytes, wrong version, cross-tenant locator, byte-length mismatch, digest mismatch and storage-read failure.

## 4. Finding C — acceptance criteria are structurally checked, not resolved against an authoritative policy

**Severity: High. Status: OPEN.**

The current Ledger submission validation requires non-empty acceptance criteria and checks that every supplied item has `passed === true`. The inspected path does not resolve criterion IDs against a canonical, versioned policy, require the exact complete set, reject duplicate/unknown IDs, or require evidence references per criterion.

A configured policy-version string is not itself the policy definition. A Reviewer-signed report containing arbitrary criterion IDs and `passed: true` therefore does not prove that every required policy criterion was evaluated.

**Required repair / proof:** identify the authoritative policy source; bind the exact policy version and required criterion IDs; require an exact, duplicate-free criterion set; bind each result to evidence; and fail closed when the policy definition or required evidence is unavailable.

## 5. Finding D — parent Lease-renewal authority chain preserved

**Disposition: Preserved and verified against the exact PR #605 parent.**

The following current PR #610 blobs are byte-identical to the exact PR #605 base `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`:
- `orchestrator-execution-permit.js`;
- `identity/tenant-directory.js`;
- `identity/tenant-directory-adapter.js`;
- `orchestrator-worker-identity.js`;
- `cloudflare-test/orchestrator-lease-renewal-permit.test.js`;
- `cloudflare-test/tenant-directory-lease-renewal-reservation.test.js`.

The modified Ledger retains the three phases: exact Task/Admission/Lease snapshot; serialized TenantDirectory reservation with a signed, request-bound permit; then permit verification and atomic Lease extension, assertion consumption and immutable renewal receipt. The full relevant CI suite passed at the audited head.

## 6. Integration inventory and runtime boundary

- PR #610 currently contains 20 changed paths.
- PR #608 currently contains 53 changed paths.
- A path-level comparison shows 15 candidate paths represented in the PR #610 diff and 38 not yet represented.

The current PR contains the Admission verifier and issuer tests, but it does not yet contain the complete child Scheduler, Directory Policy Signer and Platform Admission Signer worker/configuration/test set from PR #608. Root service bindings alone do not prove child Worker source, deployed service names, environment bindings or matching key material.

The PR #608 candidate is based on a stale parent and remains a separate source of candidate material; it is not evidence that these services are integrated on PR #610.

## 7. Exact-head verification

| Control | Exact-head result |
|---|---|
| PR #610 head | `6670613c83dfce7fa6c00e0c0db62d62b7fa0a96` |
| Cloud Engineering Connector CI #6092 | SUCCESS |
| Vitest files | 42/42 passed |
| Node tests | 229/229 passed |
| JavaScript syntax / Wrangler dry-run | PASS |
| Full History Secret Scan #9644 | SUCCESS |
| Staging smoke | SKIPPED — not claimed as passed |

The future-clock regression test passed as Node test #33. The review thread about distinguishing host-clock rejection from unsupported-field rejection was corrected with explicit `proofStage` assertions and resolved.

## 8. Required dependency-ordered work

A1. Complete PR #610's exact-parent migration compatibility and retain the parent Lease chain.

A2. Finish hostile Lease-renewal preservation checks on the final integrated SHA.

A3. Port Scheduler, intent queue, Directory Policy Signer and Platform Admission Signer one service boundary at a time; reconcile code, tests, service names and Wrangler bindings.

A4. Select/authorize the artifact backend, define immutable manifest/read-back contract, and implement independent byte verification only after the backend is known.

A5. Define authoritative acceptance-policy storage and exact criterion-set validation.

A6. Run exact-SHA functional suites, syntax/config checks, Full History Secret Scan and hostile review. Record Staging smoke separately.

A7. Keep PR Draft until all gates pass. No Main update, merge, deployment, live migration, secrets or Cloudflare mutation is authorized.

## 9. Explicit non-claims

- No artifact bytes were retrieved or independently hashed.
- No artifact storage backend has been authorized or provisioned.
- No acceptance-policy registry has been verified.
- No full deployed Platform Admission service chain or Staging runtime parity is proven.
- CI success on PR #610 does not make the separate PR #608 candidate integrated.
