# Admission Response-Boundary Hostile Review

- Evidence ID: MB-SEC-ADMISSION-TOCTOU-002
- Snapshot date: 2026-12-07
- Repository: `mohammadrezayaghoobi123-dev/Chat-gpt`
- Integration PR: #610
- Parent PR: #605
- Exact reviewed implementation snapshot: `5732f45bfb570ed7b9654041d5670a24bf99b620`
- Clean source parent used for the rebuilt PR tail: `d1ee95e74dce2fc314e34d355d44983432925b06`
- Exact base: `8cf79c819fac274dbcc10c9c0c3302b89032dd8f`
- Status: **Admission response repairs and source-level Scheduler wiring verified on an isolated Draft head; live runtime and release readiness remain unproven**

## 1. Immutable snapshot and scope

At the implementation-verification snapshot, PR #610 was Open/Draft, unmerged, and mergeable, 84 commits ahead and zero behind its exact PR #605 base. No Main branch, parent PR, Production deployment, or Staging deployment was changed by this review.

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

### Earlier response-boundary code snapshot

The response-boundary code fixes described in Findings A–C were implemented at `b655c58995499604c2f0033ad082aecec9684f9c`. At that exact head, the historical CI and Full History scan passed with Node 250/250, Vitest 42/42 files and 383/383 tests, Admission Signer 8/8, and the then-current Wrangler checks. This is retained as historical evidence, not substituted for the current integration-head verification.

### Current integration-head verification

All code controls below belong to the exact implementation-verification commit on PR #610:

`5732f45bfb570ed7b9654041d5670a24bf99b620`

| Control | Result |
|---|---:|
| Node tests | 267/267 passed |
| Vitest files | 42/42 passed |
| Vitest tests | 383/383 passed |
| Platform Admission Signer tests | 8/8 passed |
| Scheduler Durable Object queue tests | 11/11 passed |
| npm audit | 0 vulnerabilities |
| JavaScript syntax checks | PASS |
| Wrangler dry-run: Platform Admission Signer | PASS |
| Wrangler dry-run: Platform Admission Scheduler, default | PASS |
| Wrangler dry-run: Platform Admission Scheduler, Staging | PASS |
| Wrangler dry-run: Tenant Directory Signer | PASS |
| Wrangler dry-run: root default and Staging profiles | PASS |
| Full History Secret Scan | PASS — 7,819 commits scanned; no findings |
| Staging smoke | SKIPPED — not executed |

GitHub Actions:
- Cloud Engineering Connector CI: run `47831620849` (success)
- Full History Secret Scan: run `47831620860` (success)

The integration test suite includes the real Root Worker → Scheduler HTTP handler HMAC contract, persisted SQLite queue row, and exact idempotent retry replay; the Scheduler-only scheduled execution path test; the crash-recovery lease exhaustion regression; the non-shared Principal rejection test; the completed-queue-replay response test; and the Default/Staging Wrangler service-target parity test.

The HMAC test material is generated at runtime from 32 random bytes; no credential-shaped static fixture or allowlist exception is used. The earlier high-entropy test-only string was removed from the branch's reachable history rather than allowlisted. Exact-head CI and Full History Secret Scan must both pass on the rebuilt branch before the branch is considered security-clean. The Wrangler dry-runs validate configuration/build output only; they do not prove that the Workers are deployed, that live service bindings and secrets resolve, or that a Scheduled Event actually runs in Cloudflare. Staging smoke was skipped.

## 6. Finding D — source-level service chain is now wired; live runtime remains unproven

**Disposition: Source-level wiring and contract tests remediated. Live Cloudflare/Staging integration remains UNKNOWN and is a release gate.**

The earlier snapshot at `b655c58` correctly identified that PR #610 then lacked the Scheduler intake path. That finding is superseded by the selective A3 transfer completed on the current head; it must not be interpreted as the present source state.

### Current source-level call chain

1. Root MCP Worker exposes `task_submit`. It accepts only the authenticated shared service principal, resolves current TenantDirectory membership and `task.create` policy, builds a canonical `RECEIVED` Task intent, and sends a timestamped HMAC-signed request through the private `PLATFORM_ADMISSION_SCHEDULER` Service Binding. The Scheduler independently rejects any principal other than `service:shared-mcp-bearer` before queue persistence. Root responses include `queue_status`; `task_created` is true only when the queue reports `COMPLETED`, otherwise the accepted intent is not represented as a created Task. The Root Worker does not create a Task or mint Scheduler/Directory/Admission proofs.
2. Scheduler `fetch()` verifies the HMAC and canonical intent, then stores it in the SQLite-backed `AdmissionIntentQueue`. It does not mint proofs or Grants from its HTTP handler.
3. Scheduler `scheduled()` claims intents using lease tokens. Only this scheduled path mints the Scheduler Assertion, calls the Directory Policy Signer, persists the Directory Receipt, calls the Platform Admission Signer, persists the Grant, then submits a signed worker assertion and Grant to `OrchestratorLedger.createTask()`.
4. The Ledger remains the authority that atomically creates the Task and associated admission records.

### Source/configuration and test evidence

- Root Wrangler declares `PLATFORM_ADMISSION_SCHEDULER` for Default and Staging and targets the names declared by the Scheduler Worker manifest.
- Scheduler Wrangler declares separate Default and Staging Service Bindings for `DIRECTORY_POLICY_SIGNER` and `PLATFORM_ADMISSION_SIGNER`, and distinct Ledger Durable Object targets for `chat-gpt111` and `chat-gpt111-staging`.
- Static Node test `default and Staging Service bindings resolve to declared Worker names` parses the repeated Wrangler Service blocks and verifies the targets against the actual Worker names and Ledger scripts.
- Node test `task_submit interoperates with the real Scheduler HTTP intake handler` invokes the actual Scheduler Worker HTTP handler through a Service-Binding-equivalent test adapter and verifies the HMAC/intake contract.
- Node test `Scheduler rejects a non-shared intake principal before enqueueing` proves a valid HMAC cannot be used to substitute another principal.
- Node test `task_submit reports a completed idempotent replay accurately` proves a `COMPLETED` queue replay returns `queue_status: COMPLETED` and `task_created: true`.
- Vitest test `Root MCP Task Submit durably persists through the real Scheduler and SQLite queue` invokes the real Root Worker and Scheduler Worker, verifies HMAC acceptance, reads the persisted SQLite row, then retries the same intent and requires the same intent ID with exactly one persisted row.
- Scheduler Node tests verify that HTTP intake cannot mint proofs, only the scheduled handler mints PSA1 and calls Directory/Signer/Ledger, and retryable/terminal responses retain their distinct handling.
- Durable Object Vitest tests verify idempotency, canonical input hash, task-ID conflicts, serialized claims, lease-token fencing, retry/backoff, and exhaustion after eight attempts even when a scheduled run crashes before calling `release()`.

These are source-level and in-process integration proofs. The Scheduler's scheduled-path tests use controlled dependency stubs for Directory Signer, Platform Admission Signer, and Ledger; the test does not invoke all four separately deployed Cloudflare Workers in a live environment.

### Exact-head verification

At implementation-verification commit `5732f45bfb570ed7b9654041d5670a24bf99b620`:
- Cloud Engineering Connector CI run `47831620849`: success.
- Full History Secret Scan run `47831620860`: success; 7,819 commits scanned with no findings.
- Node 267/267, Vitest 42/42 files and 383/383 tests, Admission Signer 8/8, Scheduler Durable Object queue 11/11.
- All syntax checks and Wrangler dry-runs for Scheduler Default/Staging and the root Default/Staging profiles passed.
- Staging smoke was skipped.

### Remaining release gate

The source call chain is now wired and statically checked, so the former “missing source path” item is closed. However, the following remain UNKNOWN until a separately authorized non-production runtime exercise:
1. Whether the named Workers are deployed in the target Cloudflare account with the exact current code.
2. Whether each live Service Binding resolves to the intended Worker and each environment's secrets/public keysets are provisioned correctly.
3. Whether the Scheduler Cron executes in Staging, the queue migration is applied, and the Scheduled Event drains a real test intent through Directory Signer → Admission Signer → Ledger.
4. Whether retries, crash/restart recovery, cross-service error handling, and queue capacity perform as expected under live Staging conditions.

Do not infer runtime success from Wrangler dry-run or in-process tests. No speculative service rename, public route, or live-secret change was made.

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
