# Replay Registry Provider Conformance Harness Implementation Plan

> **For agentic workers:** Use the host's available task-by-task implementation workflow. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract the existing Witness and Anchor behavioral checks into a provider-neutral, reusable L0 contract suite without changing production behavior or overstating provider assurance.

**Architecture:** A test-only registrar accepts a Node test registration function, a factory returning Witness and Anchor adapters, and a deterministic request factory. It exercises only the existing public adapter methods and observable receipts/reads. Existing Keyset cryptographic verifier and high-water comparator tests remain separate because the repository has no concrete Policy, third-domain observer, or durable Consumer PREPARED provider adapters.

**Tech Stack:** Node.js 24, ECMAScript modules, `node:test`, existing Replay Authority adapters and deterministic in-memory test authorities.

## Global Constraints

- Work only on the isolated branch `docs/provider-conformance-design-20270101`, based on exact parent SHA `2f813108f3b9bef2973960a269873629d1bac456`.
- No Main/default/Production changes, merge, deploy, force-push, history rewrite, or production database migration.
- No new Durable Object, database, TRA store, Witness log, Worker route, provider resource, credential, key, or secret.
- Preserve Witness as the linearization point, Anchor as a distinct archive, Policy / Key Authority as the keyset and authorization authority, Consumer PREPARED as a separate consumer responsibility, and TRA as a stateless facade.
- Do not compare Witness event sequence, Anchor archive sequence, and Keyset epoch as one numeric stream.
- Missing, stale, partial, or unavailable evidence remains `UNKNOWN`; proven contradiction remains `QUARANTINED`.
- Fake-backed tests are labeled and reported as `CONTRACT_ONLY`; they do not prove provider durability, cryptographic custody, WORM retention, or administrative independence.
- `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.
- Do not use test-only methods such as `eventCount` as part of the provider contract; assert through `append`, `lookupByOperation`, `lookupIdentity`, `getHead`, `readEvents`, `lookupEvent`, and returned immutable evidence.
- No implementation starts until this plan is explicitly approved.

---

### Task 1: Extract reusable Witness and Anchor L0 contract suites

**Files:**
- Create: `cloud-agent/test/helpers/replay-authority-contract-suite.js`
- Modify: `cloud-agent/test/replay-authority.test.js`
- Modify: `cloud-agent/test/helpers/replay-authority-fakes.js`
- Reuse without modification: `cloud-agent/src/replay-authority.js`

**Interfaces:**
- Consumes:
  - `test(name, callback)` from Node's `node:test`.
  - `createAuthorities()` returning `{ witness, anchor, faultInjector }`. `faultInjector` is a test-only boundary with `dropNextAppendAcknowledgement(role)` and `setUnavailable(role, unavailable)`; it must be implemented by a wrapper around the adapter, not exposed by production adapters. The suite must not rely on fake-only `eventCount` or internal Maps.
  - `createRequest(overrides)` returning the existing canonical request shape.
- Produces:
  - `registerReplayAuthorityContractSuite({ test, createAuthorities, createRequest })`.
  - The registrar registers behavioral tests against only the public Witness and Anchor adapter methods. A future adapter can run the same suite by supplying its own factory and deterministic request builder.

- [ ] **Step 1: Capture the existing behavioral baseline**

Run from `cloud-agent`:

```powershell
node --test test/replay-authority.test.js
```

Expected: all 17 existing tests pass. Record the exact test count and exit code before moving any assertions. This is a behavior-preserving test extraction, so do not manufacture a failing production test for already-implemented behavior.

- [ ] **Step 2: Extract the reusable suite without weakening assertions**

Move the existing Witness and Anchor behavioral cases into `registerReplayAuthorityContractSuite`. Preserve literal expected values and all existing failure assertions. Keep adapter-shape validation and stable error-code tests in `replay-authority.test.js`, then register the extracted suite against `createInMemoryAuthorities`. Update the test fake to return the explicit `faultInjector` test seam; implement it by wrapping adapter calls so acknowledgement loss is injected after the underlying append commits, and unavailability is injected before the call reaches the fake authority. Do not add either method to production adapter classes.

The shared suite must cover:
1. Same operation ID and same request hash return the original receipt and do not append a second event.
2. Same operation ID with a changed request hash is rejected without changing the event stream.
3. Namespace-wide identity uniqueness survives shard-map epoch changes.
4. Witness compare-and-swap rejects a stale expected head.
5. A lost Witness acknowledgement is resolved through exact operation lookup and same-ID retry.
6. Anchor exact retry after lost acknowledgement returns the original event.
7. Anchor rejects event forks, sequence gaps, previous-hash mismatches, and event-hash reuse at a different immutable locator.
8. Witness and Anchor expose independently readable heads and correctly scoped event reads.
9. Namespace isolation is preserved when operation and identity identifiers are equal in separate namespaces.
10. An unavailable authority returns the existing typed retryable error and leaves the observable event stream unchanged.

Use `readEvents` and exact lookup results to assert externally observable state. Do not make `eventCount`, fake-internal Maps, or fake-specific fault-object layout part of the reusable adapter contract. The `faultInjector` is explicitly test infrastructure, not a provider capability or production API.

- [ ] **Step 3: Verify the focused suite**

Run from `cloud-agent`:

```powershell
node --test test/replay-authority.test.js
```

Expected: all retained adapter-shape/error tests and all extracted behavioral cases pass. The test count must not decrease from the baseline; any intentionally consolidated case must retain every original assertion and be listed in the review notes.

- [ ] **Step 4: Verify the complete Node contract suite**

Run from `cloud-agent`:

```powershell
npm run test:node
npm run check
```

Expected: all Node tests pass; all configured syntax checks pass. Do not claim the Cloudflare Worker runtime suite passes unless its dependencies are installed and `npm run test:runtime` completes successfully.

- [ ] **Step 5: Verify diff integrity and assurance boundary**

Run from the repository root:

```powershell
git diff --check
git status --short --branch
git diff -- cloud-agent/test/helpers/replay-authority-contract-suite.js cloud-agent/test/replay-authority.test.js
```

Expected: no whitespace errors; only the planned test helper and test registration changes appear. Confirm no production source, package scripts, runtime binding, database, Durable Object, or deployment configuration changed.

- [ ] **Step 6: Commit the independently reviewable test-only deliverable**

After all preceding checks pass and the exact branch/base/head are recorded:

```powershell
git add cloud-agent/test/helpers/replay-authority-contract-suite.js cloud-agent/test/replay-authority.test.js
git commit -m "test: extract replay authority conformance suite"
```

Do not push or open a PR until the resulting commit SHA and diff have been independently checked against the branch base. Any PR must remain Draft.

## Explicitly deferred interfaces and decisions

The repository currently exposes:
- Witness and Anchor adapter method contracts in `cloud-agent/src/replay-authority.js`.
- Keyset and Anchor cryptographic verification functions in `cloud-agent/src/replay-registry-checkpoints-v2.js`.
- D4 issuer-grant verification in `cloud-agent/src/replay-registry-d4-issuer-grant.js`.
- A pure high-water reconciliation comparator in `cloud-agent/src/replay-registry-high-water.js`.

It does not expose concrete provider adapters for Policy / Key Authority, a third-domain observer, or a durable Consumer PREPARED store. Existing Keyset/issuer-grant and high-water tests remain contract/verifier tests, not provider conformance evidence. Do not invent adapter signatures or fake these missing providers as if they were qualified. Their reusable conformance suites require a separately reviewed interface contract and a later implementation plan. Whether and how the live Consumer PREPARED store is to be exposed as an adapter remains an unresolved architecture decision; no choice is made here.

## Acceptance criteria

- Existing Witness/Anchor assertions are preserved and run through one reusable registrar.
- The registrar consumes only the existing public adapter methods and deterministic fixtures.
- Fake-only internals are not mistaken for provider interfaces.
- Focused tests, full Node tests, syntax checks, and diff checks pass.
- No production behavior or runtime infrastructure changes.
- Evidence is explicitly classified as `CONTRACT_ONLY`.
- `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.
'
