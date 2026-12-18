# Worker Access OIDC Integration — Security Evidence Matrix

**Candidate branch:** `integration/worker-access-oidc-actor-20261218`  
**Exact base commit:** `042e09bbc6c0e03985d6e281662c72f1fca63613`  
**Latest source-code head:** `3b4bfd1bf548783c767268b635f78f2a5b09a195`  
**Final exact-source-head CI (push):** `50400745956`  
**Final exact-source-head CI (PR):** `50400750347`  
**Reconciled exact-source-head full-history scan:** `50400903523` (temporary integration PR #748)  
**Status:** source-code CI passed; reconciled full-history secret scan passed on temporary integration PR #748; standalone PR #744 old-base scan remains a separately recorded failure; live Access configuration is unknown.

## 1. Traceability matrix

| Security invariant | Test evidence | Source | Implementation / test commits | CI evidence |
|---|---|---|---|---|
| Human principal derives from trusted OIDC issuer+subject, not email | `resolvePrincipal derives a stable opaque human ID from verified OIDC issuer and subject, not email`; `resolvePrincipal accepts stable OIDC issuer and subject when email is absent`; `resolvePrincipal does not require email verification for OIDC identity` | `test/tenant-authorization.test.js`, `identity/tenant-context.js` | `068ee2cad9cb611a90f29d96c2a7b9522f97f685`, `7f16f7fe59ef0c895dafe40679b46a96876371d6` | `50379570761`, `50384518188` |
| Missing/malformed email is optional metadata; verified issuer+subject remains required | Four optional-email tests; missing subject remains rejected | `test/access-oidc.test.js`, `identity/access-oidc.js` | `6fd9e7ee2774ae01bb02b9ac178bf328841a28b1`, `950ba0dde7ace6e5695b187682690adee25bde1d` | `50380555621`, `50384518188` |
| ID-token issuer, subject, audience, nonce, signature, algorithm, and time claims are enforced | Different issuer/audience, mismatched azp/nonce, expired/not-yet-valid/future-issued, missing subject, unsupported algorithm, invalid signature | `test/access-oidc.test.js` | `ce0154641f93d2312c6adec8a3d18d8d7444ba7f`, `3b0e5d54a9f39756e4ef3591482d6a0884e6012f` | `50380555621`, `50384518188` |
| JWT key/algorithm confusion is rejected | `rejects a JWKS RSA key whose declared algorithm is HMAC` | `test/access-oidc.test.js` | `e85e0ed6f68b33de65c997d5b80491f0746f6836` | `50384518188` |
| Multi-audience ID tokens require matching azp; JWKS is bounded and redirects are refused | Multi-audience/azp tests, oversized-stream cancellation, redirect-mode test | `test/access-oidc.test.js` | `daef7f30fd1553a642edf0ec15d34fe75eeb068d`, `e85e0ed6f68b33de65c997d5b80491f0746f6836` | `50375595212` (PR #737 verifier), `50384518188` |
| OAuth client redirect URI is exact and explicit consent is required | Exact redirect mismatch, consent page, approve and deny tests | `test/access-upstream.test.js` | `3772b856b5648d77a0a517383bb37555fd27cec1`, `d2e8fc8db187068376971be87306df9346ecb1c0` | `50382291526`, `50384518188` |
| Access upstream uses browser-bound single-use state, nonce, and PKCE S256; plain downgrade is rejected | State replay/cookie mismatch, nonce in authorization URL, PKCE challenge test, plain downgrade rejection | `test/access-upstream.test.js` | `3772b856b5648d77a0a517383bb37555fd27cec1`, `261c0c99f00cd11d92b37d288b7cd3eb462319cc` | `50382291526`, `50384518188` |
| Callback rejects OAuth errors, missing code, malformed transaction data, and missing ID token before completing authorization | Four callback rejection tests; successful signed RS256 callback test | `test/access-upstream.test.js` | `69d44ce284de6ec96e399eb38bf70762a2c2e948`, `e269bb319671569b74be789dee41dc29a7524e27` | `50382291526`, `50384518188` |
| Token endpoint client-auth method is explicit, not guessed | Both `client_secret_post` and `client_secret_basic` tests; no default accepted | `test/access-upstream.test.js` | `e269bb319671569b74be789dee41dc29a7524e27` | `50382291526`, `50384518188` |
| Repository reads require tenant/project selectors, membership, and exact project policy before GitHub | Missing selectors, membership denial, policy denial, scope mismatch, zero GitHub calls | `test/worker.test.js`, `identity/tenant-context.js` | `366adeaf15a0c8831fb5edc03cfdf3cd25c0c42e` | `50380123414`, `50384518188` |
| Shared MCP bearer cannot become Actor; OAuth Actor comes only from protected props and matching provider userId | Forged context with shared token, missing/tampered props, userId mismatch, header/body spoofing | `test/worker.test.js`, `worker.js` | `84fb168a85a26edac06b601f2bc7cfe157dc02e`, `3d4c108509e161ae588a449064ced76837c3a75c` | `50383919513`, `50384518188` |
| Actor reads are Tenant Directory/policy-gated; Actor writes are denied | Actor membership/policy denial before GitHub; Actor `create_change_pr` rejected | `test/worker.test.js`, `worker.js` | `84fb168a85a26edac06b601f2bc7cfe157dc02e` | `50383919513`, `50384518188` |
| OAuth Actor does not depend on the shared Service Principal secret; partial OAuth config fails closed | Actor request with no `MCP_AUTH_TOKEN`; partial issuer/resource config test | `test/worker.test.js` | `3d4c108509e161ae588a449064ced76837c3a75c` | `50383919513`, `50384518188` |

## 2. CI verification history

| CI run | Stage | Node tests | Other checks |
|---|---|---:|---|
| `50379570761` | Identity contract / optional-email principal | 222 passed, 0 failed | Workers/Vitest, npm audit, syntax, Wrangler dry-runs passed |
| `50380123414` | Tenant-gated repository reads | 228 passed, 0 failed | Workers/Vitest, npm audit, syntax, Wrangler dry-runs passed |
| `50380555621` | Access ID-token verifier | 248 passed, 0 failed | Workers/Vitest, npm audit, syntax, Wrangler dry-runs passed |
| `50382291526` | Access OAuth upstream transaction | 258 passed, 0 failed | Workers/Vitest, npm audit, syntax, Wrangler dry-runs passed |
| `50383919513` | Single Worker Actor/Service separation | 266 passed, 0 failed | Workers/Vitest, npm audit, syntax, Wrangler dry-runs passed |
| `50384518188` | Adversarial additions before scope gate | 268 passed, 0 failed | Workers/Vitest, npm audit, syntax, both Wrangler dry-runs passed; staging smoke skipped |
| `50385473695` / `50385478761` | Final read-only scope gate | 269 passed, 0 failed | Workers/Vitest, npm audit, syntax, both Wrangler dry-runs passed; staging smoke skipped; push and PR CI succeeded |

| `50400745956` / `50400750347` | Latest source-code head `3b4bfd1` | 274 passed, 0 failed | Vitest 26 files / 191 tests, npm audit 0 vulnerabilities, syntax and Wrangler checks passed; staging smoke skipped |

The CI tests use in-memory KV, deterministic Tenant Directory fixtures, mocked GitHub APIs, and generated signing keys. They do not prove live Cloudflare Access login, live KV durability, live Tenant Directory deployment, or live GitHub authorization.

## 3. Branch and secret hygiene

- Exact base-to-head comparison at source head: 50 commits ahead, 0 behind; 18 changed files.
- No `.gitleaks.toml`, `security/**`, secret-scanner workflow, historical necessity manifest, or allowlist file was changed.
- No live Access client secret, production token, nonce, or PKCE verifier is included in configuration or documentation.
- Automated tests contain deterministic synthetic placeholders only (e.g. the test client secret string and generated test nonces/verifiers); they are not credentials and are never used outside the test harness.
- Earlier standalone scan `50400750443` had separate phases: the PR-diff scan step succeeded, while the full fetched-ref/reachable-history step failed closed against the older PR #744 base with 17 baseline `generic-api-key` coordinates. These are distinct steps in one workflow, not one result being both PASS and FAIL.
- Reconciliation: temporary Draft PR #748 combined exact Actor source head `3b4bfd1bf548783c767268b635f78f2a5b09a195` with PR #745 allowlist head `324c8b97f8f1d580e7c6efc976a77c830c6a35e1`. All 17 previous finding coordinates matched the independent 32-record necessity manifest (17/17 exact matches, zero missing).
- Reconciled full-history scan `50400903523`: **PASS** — 10,314 commits scanned; 242 merge objects observed, 241 eligible, zero unsupported/unscanned; independent necessity scan passed; PR-diff, merge-resolution, and reachable-ref scan steps succeeded. This is the full-history result to rely on for the exact Actor source head. The old-base standalone failure remains recorded, not erased.
- Manual adjudication of all 17 exact commit/path/line hits: (a) one documentation sentence containing the words `client secret`, with no value; (b) four Gitleaks rule-fingerprint/hash or regex-definition values; (c) two scheduler idempotency-key fixtures; (d) two deterministic synthetic `SECRET` test fixtures in the scanner's own shell tests; (e) one signer claim-key identifier; (f) one document containing public Git commit/object identifiers; (g) three test descriptions for synthetic API_KEY placeholders / metadata; and (h) three scheduler test values (a deterministic HMAC test key and idempotency identifiers). These are test fixtures, public hashes, identifiers, or prose—not production credentials. This is a contextual manual classification, not a clean scanner result.
- The standalone old-base all-history job failed closed, but the reconciled scan on PR #748 passed under the independently reviewed necessity manifest. This does not mean the old-base run passed. If any value is later found to have been used as a live credential, it must be revoked/rotated separately.

## 4. Supported / rejected / disputed / unknown

### Supported by code and automated tests
- OIDC Actor identity is issuer+subject; email is optional metadata.
- Access ID tokens are cryptographically and semantically validated.
- OAuth client consent, PKCE S256, nonce, browser-bound state, and single-use callback are implemented.
- OAuth user ID and Tenant Directory principal ID are derived from the same canonical digest.
- Actor and Service Principal authentication are disjoint.
- Tenant membership and project policy precede repository reads.
- Actor write operations are denied; `create_change_pr` remains Service Principal-only.

### Rejected by explicit tests
- Email as the stable identity or authorization key.
- Shared `MCP_AUTH_TOKEN` as an Actor credential.
- Caller-supplied headers or body fields as identity.
- Missing/tampered OAuth props or mismatched `ctx.auth.userId`.
- Repository access after membership/policy denial.
- Actor access to `create_change_pr`.
- PKCE `plain` downgrade and mismatched JWKS algorithm metadata.

### Disputed / corrected
- The pinned Workers OAuth Provider v1.4.0 package exposes both exported `getOAuthApi(options, env)` and an instance `OAuthProvider.getOAuthApi(env)`. The implementation deliberately uses the exported helper with the shared provider-options factory; no injected `env.OAUTH_PROVIDER` is assumed.

### Unknown — not promoted to pass/fail
- Live Access SaaS OIDC application, Email One-time PIN policy, issuer/discovery document, endpoints, client ID/secret, and token endpoint authentication method.
- Production/Staging secret presence and actual `OAUTH_KV` runtime connectivity.
- Live sign-in, live Tenant Directory Durable Object behavior, and live repository authorization.
- Staging post-deploy smoke and Production readiness.

## 5. Activation and release boundary

No merge, deployment, Production change, Access app creation, secret creation, or live Cloudflare setting change occurred. The exact branch is 50 commits ahead / 0 behind its clean base and changes 18 files. `/authorize` and the callback remain fail-closed with HTTP 503 until the exact Access OIDC configuration contract in `cloud-engineering-connector/docs/access-oidc-configuration.md` is populated in the appropriate environment. A staging-only end-to-end sign-in is required before any Production consideration.


## 6. Post-review corrections and exact-source-head reconciliation

- Current source head is `3b4bfd1bf548783c767268b635f78f2a5b09a195`; source-code push CI `50400745956` and PR CI `50400750347` both passed: 274 Node tests, 26 Vitest files / 191 tests, npm audit 0 vulnerabilities, syntax and Wrangler checks passed. Staging smoke was skipped.
- The earlier automated review's stale-head finding is resolved by this updated evidence pointer. This matrix distinguishes source-code head from subsequent documentation-only commits.
- The earlier review's Gitleaks ambiguity is resolved by explicitly distinguishing the PR-diff step from the reachable-history step in standalone run `50400750443`. The old-base reachable-history step failed; it is not called a clean scan.
- The exact Actor source head was independently revalidated in temporary Draft PR #748 integration head `992b295793a06691ea2278d03d4b4ba797c9aebd`. Full History Secret Scan `50400903523` passed, including PR-diff, merge-resolution, reachable-ref and independent necessity-manifest steps.
- The literal backslash-n in the CI history table has been replaced by a real Markdown row boundary.
- Remaining operational unknowns are unchanged: live Access SaaS OIDC configuration, live KV/DO behavior, staging end-to-end login, and production readiness. No deployment or merge is implied.
