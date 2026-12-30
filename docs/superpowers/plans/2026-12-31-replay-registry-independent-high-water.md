# High-Water Coordination Contract and Conformance Plan

> Execute this plan in order on the isolated child branch. Do not create a competing TRA database or Witness log.

**Goal:** Refine the existing Phase D architecture so high-water persistence and recovery use the existing Witness, Anchor, Policy/Key Authority, and third-domain checkpoint model without dual-write ambiguity.

**Parent SHA:** `d31287f0c8a304ab911a3faa48d6169ffe46bcea`
**Branch:** `feat/replay-registry-independent-high-water-20261231`
**Design:** `docs/superpowers/specs/2026-12-31-replay-registry-independent-high-water-design.md`
**Implementation boundary:** D1-D3 only. D4 provider qualification and D5 Staging remain separate, future gates.

## Non-negotiable constraints

- No Main/default/Production changes, merge, deploy, force-push, production DB migration, credential/key provisioning, or secret exposure.
- No new TRA authoritative database, revision counter, or duplicate Witness service in this repository.
- Preserve namespace-wide operation/identity uniqueness and one-time Policy authorization semantics.
- Distinguish Witness event sequence, Anchor archive checkpoint, and Policy keyset epoch; never compare their numeric values.
- Durable PREPARED intent stays in the consumer; stable operation ID/request hash survive all retries.
- UNKNOWN is not NOT_FOUND. Only exact Anchor evidence establishes ANCHOR_CONFIRMED.
- `anti_replay_status=NOT_IMPLEMENTED` remains unchanged.

## Task 1 — Freeze the high-water and TRA coordination contract

- [x] Replace the initial competing-TRA design with the Phase D-compatible Witness/Anchor/Policy/third-domain model.
- [x] Define TRA as an orchestration/reconciliation facade with no independent authoritative state.
- [x] Define distinct Witness, Anchor, Keyset, and third-domain high-water streams.
- [x] Define durable-intent/idempotent-append/reconciliation semantics and typed outcomes.
- [x] Document that numeric revisions from different authority domains are never compared.
- [x] Document the local comparator trust boundary: its inputs must already be authenticated/verified.

Artifacts:
- `docs/superpowers/specs/2026-12-31-replay-registry-independent-high-water-design.md`
- `cloud-agent/docs/replay-registry-high-water-coordination-contract.md`

## Task 2 — Add adversarial conformance tests before comparator implementation

- [x] Add 18 focused comparator tests before implementation.
- [x] Run the new test first and record RED: module missing (`ERR_MODULE_NOT_FOUND`).
- [x] Implement a pure high-water evidence comparator; no persistence or authority database.
- [x] Cover Witness/Anchor match, pending archive, confirmed fork/ahead, third-domain pending observation, stale local reads, keyset rollback/fork, scope mismatch, malformed evidence, and cross-stream sequence separation.
- [x] Register the test in `test:node` and syntax validation.

Files:
- `cloud-agent/src/replay-registry-high-water.js`
- `cloud-agent/test/replay-registry-high-water.test.js`
- `cloud-agent/package.json`

## Task 3 — Validate design and implementation

- [x] Focused high-water + V2 verifier integration tests: 32/32 PASS (18 comparator tests + 1 integration regression + 13 existing V2 tests).
- [x] `npm run check`: PASS.
- [x] `npm run test:node`: 135/135 PASS.
- [x] Attempted `npm run test:runtime`; the existing 2,000-request compaction stress test exceeded the local Worker runtime timeout; no test was skipped or weakened.
- [x] `git diff --check`: PASS; manually inspected source, exact verifier state shape, tests, and Phase D contract alignment.
- [x] Codex read-only hostile review attempted; CLI blocked by approval-mode/WebSocket connection failure. Review status UNKNOWN; manual adversarial review completed.
- [x] Re-ran focused V2/high-water tests and full Node suite after manual-review correction.

## Task 4 — Draft PR boundary

- [ ] Confirm exact parent/base/head SHA and clean isolated branch metadata.
- [ ] Create a Draft PR only after local validation and hostile review.
- [ ] PR must state D1-D3 scope only and explicitly exclude D4 provider qualification, D5 Staging, production, real key custody, and live consume-path integration.
- [ ] No merge or deployment.

## Acceptance

This work can claim only a reviewed coordination contract and passing local provider-neutral consistency tests. It cannot claim independent Witness/Anchor operation, durable production high-water, anti-replay, anti-rollback, exactly-once behavior, or operational trust-domain independence.


### Runtime suite result (2026-12-31)

- The complete runtime suite reached 52 passing tests and 1 failing test; the failure is the existing 2,000-request Replay Registry compaction stress case, not the new pure comparator.
- The same stress case was retried with 30s, 60s, and 120s budgets and still did not complete in the available Worker runtime session. No assertion failure was observed; it was terminated by timeout.
- The unrelated stress-test source was restored to its original parent-branch version. No test was skipped or weakened in the final diff.
- Therefore runtime suite status remains NOT_COMPLETE/BASELINE_TIMEOUT, not PASS. The new comparator is covered by the Node suite and does not execute inside the Worker runtime.
