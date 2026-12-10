# Security Gate B-02b: Raw-Body HMAC Verification

## Status

Approved for isolated implementation as the first incremental B-02b deliverable. This document describes a verifier only; it does not authorize a webhook endpoint, event admission, ledger integration, or deployment.

## Objective

Verify GitHub webhook authenticity with HMAC-SHA256 over the exact request-body bytes received by the Worker. Verification must not depend on parsed JSON equivalence or any re-serialization of the payload.

## Interface

```js
async function verifyGitHubWebhookSignature({
  rawBody,         // Uint8Array: exact original request-body bytes
  signatureHeader, // unmodified X-Hub-Signature-256 header value
  secret,          // configured shared-secret string
}) // Promise<boolean>
```

The function returns `true` only when the header has the canonical `sha256=` prefix followed by exactly 64 lowercase hexadecimal characters and Web Crypto verifies the HMAC-SHA256 against an immediate snapshot of the supplied byte view. Invalid input, malformed header, empty secret, signature mismatch, or cryptographic failure returns `false`.

## Byte-preservation invariant

The verifier synchronously copies the selected `Uint8Array` bytes into a fresh snapshot before its first asynchronous Web Crypto operation, then verifies that snapshot. This closes a time-of-check/time-of-use window in which a caller could mutate the original array while key import is pending. The copy contains only the selected view bytes, including for a non-zero-offset view; unrelated bytes in its backing buffer are excluded. The verifier does not decode, parse, normalize, clone through JSON, or re-serialize the body. Differences in JSON key order, whitespace, UTF-8 bytes, or trailing newline therefore produce a different MAC and must fail verification.

## Cryptographic handling

- Algorithm: HMAC with SHA-256, implemented with the Workers-compatible Web Crypto API.
- Secret: UTF-8 encoded and imported as a non-exportable HMAC key with `verify` usage only.
- Signature: strict canonical header parsing; exactly 32 digest bytes.
- Comparison: `crypto.subtle.verify`; no ordinary string equality comparison.
- Failure behavior: fail closed with boolean `false`; no exception details, request bytes, signature bytes, or secret are returned or logged.
- Dependencies: no additional runtime dependencies.

## Explicit non-goals

This increment does not:
- add or modify any public route, Worker router, CORS rule, or request-body parser;
- select or validate GitHub event names, actions, repositories, delivery IDs, or installation identities;
- re-fetch authoritative PR metadata or bind a trusted policy ID/digest;
- create signed B-to-A envelopes, dispatch GitHub Actions, or implement OIDC/JWKS verification;
- call `SecurityGateLedger`, insert outbox records, or expose a claim endpoint;
- provision secrets, alter Production/Staging bindings, or deploy.

Each later admission/integration increment requires its own design, tests, hostile review, and explicit release gate.

## Test contract

The focused Node test suite covers valid signatures; modified bytes; JSON key reordering; whitespace and newline changes; wrong and empty secrets; missing and malformed headers; multi-byte UTF-8; non-zero-offset byte views; and boolean-only results with unsupported input types rejected.
