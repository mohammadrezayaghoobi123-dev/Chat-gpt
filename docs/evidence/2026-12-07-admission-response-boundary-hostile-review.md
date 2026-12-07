# Admission Response-Boundary Hostile Review

- Evidence ID: MB-SEC-ADMISSION-TOCTOU-002
- Snapshot date: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Integration PR: #610
- Parent PR: #605
- Exact audited head: `b655c58995499604c2f0033ad082aecec9684f9c`
- Exact base: `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`
- Status: **Source and regression-test repairs verified on an isolated Draft head; not a release or deployment approval**

## 1. Immutable snapshot and scope

PR #610 is Open/Draft, unmerged, and mergeable. At this snapshot it is 57 commits ahead and zero commits behind its exact PR #605 base. No Main branch, parent PR, Production deployment, or Staging deployment was changed by this review.

This review extends, but does not rewrite, the earlier Ledger commit-boundary snapshot documented in `2026-12-07-admission-keyset-commit-boundary-hostile-review.md`. The current scope is the response boundary across Platform Admission Signer, Admission Issuance Registry, and Tenant Directory Signer.

## 2. Finding A — stale time and key status after Registry response

**Disposition: Remediated at source and regression-test level.**

The Signer sampled `nowMs` and `nowSeconds` before asynchronous signature verification and the Registry call. When the Registry returned an idempotently stored Grant, the Signer validated the Grant expiry and returned signing-key status using those original timestamps. The Registry's own transaction fence could pass while a key was still inside its `verify_only` grace; the grace could then expire before the Signer response. A similar gap existed for the Scheduler and Directory proof keys after the Registry response.

### Falsification evidence

- On test-only head `9cdbf5825553ad49337bf4d4561aadbc4350661d`, the Signer-grace replay test failed: expected HTTP 409, received HTTP 200. CI run: `47817240627`.
- On test-only head `d2031a4ba33b60a80edc2b337dc31bddfee36b66`, both the Signer-grace and Scheduler-proof-grace replay tests failed: each expected HTTP 409 and received HTTP 200. CI run: `47817478480`.

### Repair

At `df1ac9dcacac858a16aa42d6e0f051be62816fb6`, the Signer now:
1. Parses the Registry response and computes the returned Grant digest before the final clock sample.
2. Samples `Date.now()` again after all asynchronous work.
3. Rechecks Grant issuer and expiry, the returned Grant's signing-key status, and both the Scheduler and Directory proof-key statuses at that fresh time.
4. Constructs the response without another asynchronous operation after the final check.

The response fence rejects an expired Grant with `IDEMPOTENCY_GRANT_EXPIRED`, an unusable returned signing key with `ISSUED_GRANT_KEY_REVOKED`, and an expired Scheduler/Directory proof-key grace with `PROOF_KEY_UNUSABLE_AT_RESPONSE`.

### Regression coverage

The following tests pass on the final head:

- `idempotent replay rejects a stored Grant after its Signer verify-only grace expires before response`
- `idempotent replay rejects a Scheduler proof after its verify-only grace expires before response`
- `idempotent replay rejects a Directory proof after its verify-only grace expires before response`

The Directory replay test was added on `3162514d92fffb1ac0009f3bc26b1c56740d1d41`.

## 3. Finding B — Directory Signer used a Scheduler proof after its key grace expired

**Disposition: Remediated at source and regression-test level.**

The Directory Signer verified the Scheduler assertion near request entry, then awaited TenantDirectory membership and policy operations, signed a Directory Receipt, and computed its digest. It did not recheck the Scheduler proof key's `verify_only` deadline or the proof expiry after those asynchronous operations.

### Falsification evidence

On test-only head `bc9e2512673b6a68b1ec1c20de10f6bbe8e0c498`, the deterministic test advanced the clock beyond the Scheduler key grace while the Directory policy read was in flight. The worker returned HTTP 201 instead of the expected HTTP 401. CI run: `47818524840`.

### Repair

At `b655c58995499604c2f0033ad082aecec9684f9c`, the Directory Signer captures the Scheduler proof key status after initial proof validation. After Directory Receipt signing and digest computation, it samples the clock again and rejects if:
- the Scheduler assertion or generated Receipt has expired; or
- the Scheduler proof key is no longer active or within its explicit `verify_only` grace.

The final synchronous response fence is after all asynchronous signing/digest work. The response is constructed without another asynchronous operation.

Regression test passing on the final head:

- `rejects a Scheduler proof whose verify-only grace expires during Directory policy reads`

## 4. Finding C — TenantDirectory failures were mislabeled as authentication failures

**Disposition: Remediated at source and regression-test level.**

The Directory Signer previously mapped missing TenantDirectory bindings, adapter construction errors, and membership RPC failures through its outer default error path as HTTP 401. This confused service availability with caller authentication. The request validator also allowed a tenant identifier up to 160 characters, while `tenant-directory-adapter.js` accepts at most 128.

### Falsification evidence

On test-only head `87533bcc7be1cb27ecc9c8b681b8bbbeab9ca073`, CI reproduced both mismatches:
- missing binding / membership RPC failure: expected HTTP 503, received HTTP 401;
- a validly signed 129-character tenant ID: expected HTTP 400, received HTTP 401.

CI run: `47818082392`.

### Repair

At `de8a5708a24d35eaddb25a21183ae6d72c25b021`:
- Tenant ID validation now enforces the adapter's 128-character limit before proof verification or Directory lookup.
- Adapter construction and `getActiveMembership` are wrapped as a service boundary. Binding, adapter, or RPC failures map to `503 TENANT_DIRECTORY_UNAVAILABLE`.
- A confirmed inactive/missing membership remains `403 TENANT_MEMBERSHIP_REQUIRED`.
- A stale membership version remains `409 TENANT_MEMBERSHIP_STALE`; explicit policy denial remains `403 PROJECT_ACCESS_DENIED`.

Regression tests passing on the final head:

- `maps TenantDirectory binding and membership RPC failures to retryable 503 responses`
- `rejects tenant identifiers longer than the TenantDirectory adapter limit before lookup`

The corresponding inline review comment was answered. At the final snapshot there are no unresolved PR review threads.

## 5. Exact-head verification

All evidence below belongs to the exact final PR #610 head:

`b655c58995499604c2f0033ad082aecec9684f9c`

| Control | Result |
|---|---:|
| Node tests | 250/250 passed |
| Vitest files | 42/42 passed |
| Vitest tests | 383/383 passed |
| Platform Admission Signer Vitest file | 1/1 passed |
| Platform Admission Signer Vitest tests | 8/8 passed |
| npm audit | 0 vulnerabilities |
| JavaScript syntax checks | PASS |
| Wrangler dry-run: Platform Admission Signer | PASS |
| Wrangler dry-run: Tenant Directory Signer | PASS |
| Wrangler dry-run: top-level default and Staging profiles | PASS |
| Full History Secret Scan | PASS |
| Staging smoke | SKIPPED — not executed |

GitHub Actions:
- Cloud Engineering Connector CI: run `47818688237` (success)
- Full History Secret Scan: run `47818688377` (success)

The workflow's Staging smoke job was skipped. Dry-run validation does not establish deployed Worker, Durable Object, binding, or Staging runtime parity.

## 6. Finding D — deployed service chain is not proven wired

**Severity: High for any claim of an end-to-end integrated admission path. Status: OPEN / NOT PROVEN.**

The current source and Wrangler manifests do not show one complete, internally authenticated invocation path from the primary Worker through Directory Signer and Admission Signer to the Ledger.

Evidence at the audited source snapshot:

- Root `wrangler.toml` declares `main = "index.js"`; `index.js` exports the root `worker.js` as the default Worker.
- The root `worker.js` tool dispatcher contains repository inspection/read, engineering standards, architecture review, and draft-PR operations. It contains no call to `env.ADMISSION_SIGNER`, no Directory Signer invocation, and no Task Admission route.
- Root Wrangler declares `ADMISSION_SIGNER` with service target `chat-gpt111-admission-signer` (and `chat-gpt111-admission-signer-staging` in Staging).
- The child Platform Admission Signer Wrangler declares its Worker name as `master-brain-platform-admission-signer` (and `master-brain-platform-admission-signer-staging` in Staging). These names do not match the root service targets.
- Platform Admission Signer declares its `ISSUANCE_REGISTRY` Durable Object binding, but no `DIRECTORY_SIGNER` service binding.
- Directory Signer declares its own Worker name and `TENANT_DIRECTORY` Durable Object binding, but no incoming service binding or route is declared in its checked Wrangler manifest.
- The Admission Signer request schema requires a caller-supplied `directoryReceipt`; its worker does not invoke Directory Signer.

This proves that the checked source/manifests do not yet demonstrate the intended call chain. It does **not** prove that no account-level route or external caller exists outside the inspected repository; those remain UNKNOWN until independently evidenced. The `ADMISSION_SIGNER` service target may also refer to an older or separately deployed Worker, but it is not the name declared by the child Signer manifest.

### Required integration proof

1. Approve an explicit call topology and service ownership: Scheduler → Directory Signer → Admission Signer → Ledger, including exact request/response contracts and trust boundaries.
2. Identify the authoritative deployed Worker names for default and Staging. Align Wrangler service targets with those names, or document why a different target is intentional.
3. Add the required Directory Signer binding at the correct caller, or demonstrate the authorized external caller and its identity/transport contract.
4. Implement the internal call sequence without exposing an unauthenticated public route or accepting caller-substituted Directory receipts.
5. Add integration tests using Service Binding stubs that prove the Scheduler assertion, Directory Receipt digest, Admission Grant, and Ledger request are bound to the same tenant/project/task/admission identifiers.
6. Verify default and Staging service-binding parity with executable configuration checks and a non-production end-to-end smoke test.

No speculative service rename, new public route, or unverified caller was added in this review. A binding-only change would not repair the missing invocation path and could connect the system to the wrong Worker.

## 7. Residual boundaries and open work

1. **Response-time semantics:** the final time-dependent checks occur synchronously after the last asynchronous operation and immediately before response construction. No software check can guarantee that a key remains valid at the exact instant a remote client receives bytes after the response has left the Worker. This review does not claim an atomic lock on wall-clock time or network delivery.
2. **Runtime parity:** no live Worker, Durable Object, secret, Cloudflare setting, database, or artifact object was accessed or changed. Staging smoke remains UNKNOWN because it was skipped.
3. **Completion Evidence:** the separate hostile audit `2026-12-07-platform-admission-completion-evidence-hostile-audit.md` still records the missing authoritative artifact-byte read-back proof as OPEN.
4. **Acceptance policy:** the same prior audit records authoritative, versioned acceptance-criteria resolution and exact-set enforcement as OPEN.
5. The current evidence proves the tested response/Directory boundaries; it does not prove that the entire Master Brain integration or end-to-end Task → execution → immutable artifact → independent verification → Ledger settlement chain is complete.

## 8. Safety boundary

- PR #610 remains Open/Draft and unmerged.
- No Main update, merge, Production deployment, or Staging deployment was performed.
- No live data, credentials, secrets, or Cloudflare configuration were changed.
- CI success and Full History scan success are source-branch evidence, not release authorization.
