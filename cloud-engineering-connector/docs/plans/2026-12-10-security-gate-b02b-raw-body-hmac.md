# Security Gate B-02b Raw-Body HMAC Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an isolated, dependency-free GitHub webhook HMAC-SHA256 verifier that authenticates the exact raw request bytes without exposing a webhook route or connecting to the Security Gate ledger.

**Architecture:** Implement a pure asynchronous verifier using the Workers-compatible Web Crypto API. It accepts a `Uint8Array` containing the exact request-body bytes, snapshots the selected bytes synchronously before any asynchronous cryptographic operation, and returns a boolean without parsing or normalizing the body. The verifier remains unconnected to `worker.js`, public routes, event admission, PR lookup, policy resolution, dispatch, and `SecurityGateLedger`.

**Tech Stack:** JavaScript ES modules, Cloudflare Workers Web Crypto (`crypto.subtle`), Node.js `node:test`, existing Cloudflare Workers test loader, npm scripts.

## Global Constraints

- Validate HMAC-SHA256 over the exact raw request-body bytes; never parse and re-serialize JSON before verification.
- Use the strict header representation `sha256=` followed by exactly 64 lowercase hexadecimal characters.
- Treat malformed headers, wrong signatures, wrong secrets, and empty secrets as verification failures.
- Do not log, return, or embed the secret, signature material, or request body in error messages or results.
- Add no runtime dependencies.
- Do not add a webhook route or alter the Worker request router in this increment.
- Do not connect this verifier to `SecurityGateLedger`, an outbox, an event/action allowlist, PR re-fetch, policy registry, or any dispatch path.
- Keep PR #629 as the B-02a ledger base; this increment is a separate branch and draft PR based on the B-02a branch.
- Do not merge or deploy. Preserve the existing Production and Staging bindings and secrets unchanged.

---

### Task 1: Add and verify the isolated raw-body HMAC verifier

**Files:**
- Create: `cloud-engineering-connector/security-gate-webhook-hmac.js`
- Create: `cloud-engineering-connector/test/security-gate-webhook-hmac.test.js`
- Create: `cloud-engineering-connector/docs/SECURITY-GATE-B02B-RAW-BODY-HMAC-DESIGN.md`
- Modify: `cloud-engineering-connector/package.json` (add syntax checks for the new module and test file to the existing `check` script)
- Existing test convention: `cloud-engineering-connector/test/worker.test.js`
- Existing test loader: `cloud-engineering-connector/test/cloudflare-workers-loader.js`

**Interfaces:**
- Export: `async function verifyGitHubWebhookSignature(input)`
- Input: a non-array object with `rawBody` (`Uint8Array` of the exact request-body bytes), `signatureHeader` (the unmodified header string), and `secret` (the configured shared-secret string).
- Output: `true` only when the header is canonical and Web Crypto verifies the HMAC-SHA256; otherwise `false`.
- Consumes: the Workers-compatible global `crypto.subtle`; no repository state or network access.
- No caller is added in this task.

- [ ] **Step 1: Add the focused failing tests**

Create `test/security-gate-webhook-hmac.test.js` using `node:test` and `node:assert/strict`. Generate expected HMACs in the test with `crypto.subtle.importKey` and `crypto.subtle.sign`, not by copying a hard-coded signature.

Cover:
1. A valid signature for exact UTF-8 bytes returns `true`.
2. Changing one body byte returns `false`.
3. Reordering JSON keys returns `false` when the signed original byte sequence is supplied as the reference; the altered byte sequence must not authenticate.
4. Adding/removing whitespace or a trailing newline returns `false`.
5. A different secret returns `false`.
6. Missing, empty, wrong-prefix, uppercase-hex, non-hex, short, and overlong signature headers return `false`.
7. An empty secret returns `false`.
8. A multi-byte UTF-8 payload verifies only when the original encoded bytes are supplied.
9. A non-zero-offset `Uint8Array.subarray()` verifies the selected view bytes, not the entire backing buffer.
10. Absent, null, array, and primitive argument containers return `false`.
11. An argument object with a throwing property getter returns `false` without leaking the thrown message.
12. Mutating the caller's original array immediately after invoking the verifier does not change the snapshot being authenticated.
13. The result is a boolean and does not contain the body, secret, or signature material.

- [ ] **Step 2: Verify the relevant failure**

Run from `cloud-engineering-connector/`:

```bash
node --experimental-loader ./test/cloudflare-workers-loader.js --test test/security-gate-webhook-hmac.test.js
```

Expected: the test process fails because `security-gate-webhook-hmac.js` and its exported verifier do not yet exist; no existing test is modified to manufacture the failure.

- [ ] **Step 3: Implement the minimum behavior**

Implement only `verifyGitHubWebhookSignature`:
- Reject absent, null, array, or primitive argument containers before destructuring; reject non-`Uint8Array` bodies, non-string headers/secrets, and empty secrets with `false`.
- Require the exact regular expression `^sha256=[0-9a-f]{64}$`.
- Snapshot the selected body view synchronously with a fresh `Uint8Array` copy before the first `await`; verify only that immutable-by-ownership snapshot.
- Import the UTF-8 encoded secret as a non-exportable HMAC key with SHA-256 using `crypto.subtle.importKey`.
- Use `crypto.subtle.verify("HMAC", key, suppliedDigest, bodySnapshot)` so the platform performs the MAC comparison; do not use ordinary string equality for signature comparison.
- Return only a boolean. Do not include secret, body, signature, or cryptographic exception details in results or logs.
- Do not add route handling, body parsing, event filtering, ledger calls, or other integration code.

Write the design document with the exact interface, byte-preservation invariant, strict header contract, fail-closed behavior, explicit non-goals, and test coverage.

- [ ] **Step 4: Verify the focused pass**

Run:

```bash
node --experimental-loader ./test/cloudflare-workers-loader.js --test test/security-gate-webhook-hmac.test.js
```

Expected: all focused HMAC tests pass; malformed inputs and byte mutations return `false`.

- [ ] **Step 5: Run affected integration checks**

Add `node --check security-gate-webhook-hmac.js` and `node --check test/security-gate-webhook-hmac.test.js` to the existing `check` script without removing or weakening any current checks. Then run:

```bash
npm run test:node
npm run test:do
npm run check
```

Expected: all existing Node tests, Durable Object tests, syntax checks, and Production/Staging Wrangler dry-runs pass. Confirm the Worker router and Wrangler bindings are unchanged by this increment.

- [ ] **Step 6: Commit the passing deliverable**

```bash
git add cloud-engineering-connector/security-gate-webhook-hmac.js cloud-engineering-connector/test/security-gate-webhook-hmac.test.js cloud-engineering-connector/docs/SECURITY-GATE-B02B-RAW-BODY-HMAC-DESIGN.md cloud-engineering-connector/package.json
git commit -m "feat: add isolated raw-body webhook HMAC verifier"
```

**Unresolved product decisions:** None for this isolated verifier. Whether a later increment adds a webhook route, GitHub event/action/repository allowlists, authoritative PR re-fetch, trusted policy binding, or transactional Ledger admission remains explicitly outside this task and requires its own design and review gate.
