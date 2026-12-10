# Security Gate Ledger B-02 — Hostile Review

- Review date: 2026-12-09
- Reviewed branch: `security/security-gate-ledger-b02-20261209`
- Reviewed code/config head: `96a4d98040526e97b33e40fa7b0652790edfd799`
- Target baseline: `main`
- Review type: adversarial implementation review; staging-only test configuration
- Disposition: ledger core implemented and CI-tested; B-02 integration remains incomplete

## Implemented and verified

1. **Isolation:** new `SecurityGateLedger` class and `SECURITY_GATE_LEDGER` binding exist only in the Staging Wrangler environment. Production Wrangler bindings and `OrchestratorLedger` remain unchanged.
2. **SQLite schema:** versioned migration ledger, dedicated request/outbox tables, unique delivery ID/nonce/correlation ID/event ID constraints, foreign-key relationship, and fail-closed post-migration integrity checks.
3. **Request admission:** bounded `mbtg1` envelope, exact SHA-256 envelope digest verification before SQL transaction, 32-byte nonce encoded as 64 lowercase hexadecimal characters, and signed-request expiry capped at 15 minutes.
4. **Atomic persistence:** request row and outbox row are inserted in one `transactionSync` transaction. Returned rows are checked; exceptions roll back the transaction.
5. **Replay claim:** atomic `ISSUED -> CLAIMED` compare-and-set, exact run ID/attempt binding, same-attempt idempotency, replay rejection, and correlation binding.
6. **Capacity/expiry:** 1,000 unresolved-request ceiling, 10,000 retained-row ceiling, expired unclaimed requests transition to `STALE`, and their pending/retryable outbox rows become `DEAD_LETTER`.
7. **Retention:** stale tombstones are pruned in bounded batches only after 30 days; `CLAIMED` and `UNKNOWN` records are not automatically pruned.
8. **Outbox lifecycle primitives:** exact signed envelope is persisted; leases are capped at five minutes; lease generation fences stale workers; retries are bounded to eight attempts with bounded backoff; permanent/exhausted failures dead-letter; dispatch results from expired leases are rejected.
9. **Test coverage:** 221 Node tests and 210 Cloudflare Durable Object tests passed; Wrangler syntax/configuration checks passed.
10. **Staging release integration:** pre-deploy inspection now allows only the not-yet-deployed `SECURITY_GATE_LEDGER` binding while requiring the existing three namespaces; post-deploy inspection requires all four. `WRITE_CONTROL` remains pinned and unchanged. Production Wrangler bindings remain unchanged.

## Hostile findings corrected during this increment

| ID | Finding | Correction |
|---|---|---|
| HR-01 | Nonce encoding diverged from the authoritative A contract (Base64URL vs lowercase hex). | Enforced 64-character lowercase hexadecimal encoding for 32 random bytes. |
| HR-02 | Outbox digest was not bound to the exact persisted envelope bytes. | Compute SHA-256 over exact UTF-8 envelope bytes before admission; reject mismatch. |
| HR-03 | Expired lease owner could record a result before another worker reclaimed the lease. | Require `lease_until > now` in both result lookup and compare-and-set update. |
| HR-04 | Existing migration version could mask a missing table or broken foreign key. | Verify required tables, exact migration ledger version, and `PRAGMA foreign_key_check` on schema validation. |
| HR-05 | Capacity and expiry behavior was not bounded. | Enforce unresolved/retained ceilings, maximum 15-minute request lifetime, stale transition, and 30-day bounded tombstone retention. |
| HR-06 | Dispatch retries could accidentally create a new envelope or allow stale lease owners. | Persist the exact envelope and use event identity, lease owner, and monotonic lease generation for fenced result updates. |

## Residual blockers — not implemented

- No GitHub webhook HTTP receiver or raw-body HMAC verification.
- No event/action/repository allowlist or authoritative target PR re-fetch.
- No trusted policy registry lookup or policy digest binding.
- No B-side Ed25519 signer/key rotation implementation.
- No GitHub App provisioning, installation-token minting, or A Actions dispatch call.
- No OIDC/JWKS verifier or narrow HTTPS claim endpoint; current `claimRequest` is an internal ledger primitive and must not be exposed directly.
- No Worker dispatcher, alarm handler, scheduled recovery sweep, or end-to-end proof of at-least-once dispatch.
- No terminal scan-result reconciliation API for `COMPLETED`, `FAILED`, `UNKNOWN`, or `STALE` outcomes.
- No B-only authoritative GitHub Check publisher.
- No production Durable Object binding, namespace migration, secret provisioning, deployment, or live integration test.

## Security disposition

- This increment is **ledger core only**, not a working Trusted Security Gate.
- A green test suite proves the tested ledger behaviors only; it does not prove webhook authenticity, OIDC identity, dispatch delivery, scan safety, or Check publication.
- Production binding and all external credentials remain absent.
- Keep the PR Draft. Do not merge or deploy until the residual blockers have independent atomic increments and hostile review.


## 2026-12-10 integration revalidation

- The staging release contract mismatch discovered during cross-PR review was corrected in the same Draft PR. The staging preflight accepts exactly one planned missing binding (`SECURITY_GATE_LEDGER`) and still requires the other existing application namespaces; post-deploy verification requires all four application classes.
- CI for head `96a4d98040526e97b33e40fa7b0652790edfd799`: Cloud Engineering Connector CI passed (221 Node tests, 210 Durable Object tests, syntax checks, and Wrangler dry-run for Production and Staging configs).
- Full-history secret scan remains failed closed. PR diff scan found no leaks; all 205 merge resolutions were covered (204 eligible, 0 unscanned); the full-history baseline step reported 12 historical `generic-api-key` findings at existing commit/path/line coordinates. These are not treated as false positives or newly introduced by this PR without independent adjudication. The findings remain a repository-level release blocker and were not broadly allowlisted or suppressed here.
- No production binding, secrets, deployment, workflow dispatch, scan, attestation, authoritative Check, merge, or runtime integration was performed.
