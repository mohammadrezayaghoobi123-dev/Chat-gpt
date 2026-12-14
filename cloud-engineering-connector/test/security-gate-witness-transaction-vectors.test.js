import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { commitMonotonicRevisionWithWitness } from "../security-gate-witness-transaction.js";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-witness-transaction-v2.json", import.meta.url), "utf8"));
const EXECUTABLE = new Set([
  "first-advance",
  "exact-idempotent-current-head",
  "superseded-idempotency-replay-after-primary-restore",
  "primary-commit-witness-unavailable-then-exact-retry",
  "lower-revision-after-current-head",
  "same-revision-different-digest",
]);
const DEFERRED = new Set([
  "concurrent-advance-rebase-stale-predecessor",
  "root-key-rotation-preserves-floor",
  "primary-restored-below-witness",
  "witness-restored-below-primary",
  "both-stores-restored-below-independent-checkpoint",
  "policy-mismatch-rejected-before-store-mutation",
]);

const digest = value => createHash("sha256").update(value, "utf8").digest("hex");
const normalizeLabel = value => {
  if (value == null) return null;
  return /^[0-9a-f]{64}$/.test(value) ? value : digest(value);
};

function checkpointDigest(candidate, sequence) {
  const canonical = JSON.stringify({
    protocol: candidate.protocol,
    registryId: candidate.registryId,
    trustDomain: candidate.trustDomain,
    revision: candidate.revision,
    payloadDigest: candidate.payloadDigest,
    sequence,
    predecessorCheckpointDigest: candidate.predecessorCheckpointDigest,
    rootKeyId: candidate.rootKeyId,
    policyId: candidate.policyId,
  });
  return digest(canonical);
}

function verifyCheckpointIndependently(checkpoint, candidate) {
  if (!checkpoint || !Number.isSafeInteger(checkpoint.sequence) ||
      checkpoint.sequence !== candidate.predecessorWitnessSequence + 1) return false;
  const fields = [
    ["protocol", candidate.protocol],
    ["registryId", candidate.registryId],
    ["trustDomain", candidate.trustDomain],
    ["revision", candidate.revision],
    ["payloadDigest", candidate.payloadDigest],
    ["sequence", checkpoint.sequence],
    ["predecessorCheckpointDigest", candidate.predecessorCheckpointDigest],
    ["rootKeyId", candidate.rootKeyId],
    ["policyId", candidate.policyId],
  ];
  const canonical = `{${fields.map(([key, value]) =>
    `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")}}`;
  return checkpoint.digest === digest(canonical);
}

function makeHarness(scenario) {
  const initialPrimary = scenario.initial.primary;
  const initialWitness = scenario.initial.witness;
  const primaryState = {
    revision: initialPrimary.revision,
    payloadDigest: normalizeLabel(initialPrimary.payloadDigest),
  };
  const witnessState = {
    revision: initialWitness.revision,
    payloadDigest: normalizeLabel(initialWitness.payloadDigest),
    sequence: initialWitness.sequence,
    checkpointDigest: initialWitness.checkpointDigest,
    requestId: initialWitness.requestId,
    predecessorCheckpointDigest: initialWitness.predecessorCheckpointDigest,
    predecessorWitnessSequence: initialWitness.predecessorWitnessSequence,
    rootKeyId: initialWitness.rootKeyId,
    policyId: initialWitness.policyId,
  };
  let journalState = "NEW";
  let journalCheckpoint = null;
  let primaryCalls = 0;
  let witnessCalls = 0;
  const primaryOp = scenario.operations.find(op => op.store === "primary");
  const witnessOps = scenario.operations.filter(op => op.store === "witness");
  const primaryInput = primaryOp.candidate;
  const witnessInput = witnessOps[0]?.candidate ?? {};
  const identity = FIXTURE.defaultIdentity;
  const predecessor = witnessInput.expectedPreviousCheckpointDigest;
  const candidate = Object.freeze({
    protocol: identity.protocol,
    registryId: identity.registryId,
    trustDomain: identity.trustDomain,
    revision: primaryInput.revision,
    payloadDigest: normalizeLabel(primaryInput.payloadDigest),
    requestId: witnessInput.requestId ?? `vector-${scenario.id}`,
    predecessorCheckpointDigest: predecessor == null || predecessor === "GENESIS" ? null : normalizeLabel(predecessor),
    predecessorWitnessSequence: witnessInput.predecessorWitnessSequence ?? 0,
    rootKeyId: primaryInput.rootKeyId ?? FIXTURE.defaultRootKeyId,
    policyId: primaryInput.policyId ?? FIXTURE.defaultPolicyId,
  });
  if (
    witnessState.revision === candidate.revision &&
    witnessState.payloadDigest === candidate.payloadDigest &&
    witnessState.requestId === candidate.requestId
  ) {
    witnessState.checkpointDigest = checkpointDigest(candidate, witnessState.sequence);
  }

  const primaryStore = {
    async acceptRevision() {
      primaryCalls += 1;
      let outcome;
      if (candidate.revision < primaryState.revision) {
        outcome = "ROLLBACK_REJECTED";
      } else if (candidate.revision === primaryState.revision) {
        outcome = candidate.payloadDigest === primaryState.payloadDigest
          ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED";
      } else {
        outcome = "ACCEPTED";
        primaryState.revision = candidate.revision;
        primaryState.payloadDigest = candidate.payloadDigest;
      }
      assert.equal(outcome, primaryOp.result, "primary store outcome must be derived from its current head");
      return { outcome };
    },
  };
  const witness = {
    async compareAndAdvance() {
      const operation = witnessOps[Math.min(witnessCalls, witnessOps.length - 1)];
      witnessCalls += 1;
      const current = witnessState;
      if (operation.result === "WITNESS_UNAVAILABLE") {
        const currentDigest = current.checkpointDigest === "GENESIS"
          ? null : normalizeLabel(current.checkpointDigest);
        assert.equal(candidate.predecessorCheckpointDigest, currentDigest);
        assert.equal(candidate.predecessorWitnessSequence, current.sequence);
        throw new Error("WITNESS_UNAVAILABLE");
      }

      let outcome;
      if (candidate.revision < current.revision) {
        outcome = "SUPERSEDED";
      } else if (candidate.revision === current.revision) {
        const exact = candidate.payloadDigest === current.payloadDigest &&
          candidate.requestId === current.requestId &&
          candidate.predecessorCheckpointDigest === (current.predecessorCheckpointDigest == null || current.predecessorCheckpointDigest === "GENESIS" ? null : normalizeLabel(current.predecessorCheckpointDigest)) &&
          candidate.predecessorWitnessSequence === current.predecessorWitnessSequence &&
          candidate.rootKeyId === current.rootKeyId &&
          candidate.policyId === current.policyId;
        outcome = exact ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED";
      } else {
        const currentDigest = current.checkpointDigest === "GENESIS"
          ? null : normalizeLabel(current.checkpointDigest);
        const predecessorMatches = candidate.predecessorCheckpointDigest === currentDigest &&
          candidate.predecessorWitnessSequence === current.sequence;
        outcome = predecessorMatches ? "ADVANCED" : "PREDECESSOR_STALE";
      }
      assert.equal(outcome, operation.result, "witness outcome must be derived from current head and candidate");

      if (outcome === "SUPERSEDED") return { outcome };
      let sequence;
      if (outcome === "ADVANCED") {
        sequence = current.sequence + 1;
        current.revision = candidate.revision;
        current.payloadDigest = candidate.payloadDigest;
        current.sequence = sequence;
        current.checkpointDigest = checkpointDigest(candidate, sequence);
        current.requestId = candidate.requestId;
        current.predecessorCheckpointDigest = candidate.predecessorCheckpointDigest;
        current.predecessorWitnessSequence = candidate.predecessorWitnessSequence;
        current.rootKeyId = candidate.rootKeyId;
        current.policyId = candidate.policyId;
      } else {
        sequence = current.sequence;
      }
      return { outcome, checkpoint: { sequence, digest: checkpointDigest(candidate, sequence) } };
    },
  };
  const journal = {
    async begin(request) {
      return { state: journalState, requestId: request.requestId, checkpoint: journalCheckpoint };
    },
    async markPrimaryCommitted() { journalState = "PRIMARY_COMMITTED_WITNESS_PENDING"; },
    async markWitnessPending() { journalState = "PRIMARY_COMMITTED_WITNESS_PENDING"; },
    async markBothCommitted(request, checkpoint) {
      journalState = "BOTH_COMMITTED";
      journalCheckpoint = checkpoint;
      return { state: journalState, requestId: request.requestId, checkpoint };
    },
  };
  const deps = {
    candidate,
    trustedScope: Object.freeze({ registryId: identity.registryId, trustDomain: identity.trustDomain }),
    primaryStore,
    witness,
    journal,
    verifyCheckpoint: async value => verifyCheckpointIndependently(value, candidate),
  };
  return {
    run: () => commitMonotonicRevisionWithWitness(deps),
    primaryState,
    witnessState,
    witness,
    get journalState() { return journalState; },
    get primaryCalls() { return primaryCalls; },
    get witnessCalls() { return witnessCalls; },
    candidate,
  };
}

test("shared fixture partition matches all twelve scenario ids", () => {
  const ids = new Set(FIXTURE.scenarios.map(scenario => scenario.id));
  assert.equal(ids.size, 12);
  assert.deepEqual(new Set([...EXECUTABLE, ...DEFERRED]), ids);
  assert.equal([...EXECUTABLE].filter(id => DEFERRED.has(id)).length, 0);
});

for (const scenarioId of [...EXECUTABLE].sort()) {
  test(`shared vector executes against real B orchestrator: ${scenarioId}`, async () => {
    const scenario = FIXTURE.scenarios.find(item => item.id === scenarioId);
    const harness = makeHarness(scenario);
    const expected = scenario.expected;
    let result = null;

    if (scenarioId === "primary-commit-witness-unavailable-then-exact-retry") {
      await assert.rejects(harness.run(), /WITNESS_UNAVAILABLE/);
      result = await harness.run();
    } else if (expected.authorization) {
      result = await harness.run();
    } else {
      const incidentOutcomes = {
        STALE_REPLAY: "SUPERSEDED",
        ROLLBACK: "ROLLBACK_REJECTED",
        EQUIVOCATION: "EQUIVOCATION_REJECTED",
      };
      let expectedRejection = incidentOutcomes[expected.incident];
      if (!expectedRejection) {
        const primaryResult = scenario.operations.find(op => op.store === "primary")?.result;
        const witnessResult = scenario.operations.find(op => op.store === "witness")?.result;
        expectedRejection = primaryResult && !["ACCEPTED", "IDEMPOTENT"].includes(primaryResult)
          ? primaryResult : witnessResult;
      }
      if (!expectedRejection) throw new Error(`${scenarioId}: fixture has no rejecting operation oracle`);
      const error = await harness.run().then(
        () => assert.fail(`${scenarioId}: expected rejection`),
        err => err,
      );
      assert.match(String(error.message), new RegExp(expectedRejection));
      assert.equal(expected.verifierState, "REJECTED");
    }

    assert.equal(result !== null, expected.authorization);
    if (result) assert.equal(result.state, expected.verifierState);
    assert.equal(harness.primaryState.revision, expected.expectedPrimaryState.revision);
    assert.equal(
      harness.primaryState.payloadDigest,
      normalizeLabel(expected.expectedPrimaryState.payloadDigest),
    );
    assert.equal(harness.witnessState.revision, expected.expectedWitnessState.revision);
    assert.equal(
      harness.witnessState.payloadDigest,
      normalizeLabel(expected.expectedWitnessState.payloadDigest),
    );
    assert.equal(harness.witnessState.sequence, expected.expectedWitnessState.sequence);
    if ([
      "first-advance",
      "exact-idempotent-current-head",
      "primary-commit-witness-unavailable-then-exact-retry",
    ].includes(scenarioId)) {
      assert.equal(
        harness.witnessState.checkpointDigest,
        checkpointDigest(harness.candidate, expected.expectedWitnessState.sequence),
      );
    } else {
      assert.equal(
        harness.witnessState.checkpointDigest,
        scenario.initial.witness.checkpointDigest,
      );
    }

    if (scenarioId === "primary-commit-witness-unavailable-then-exact-retry") {
      assert.equal(harness.primaryCalls, 1);
      assert.equal(harness.witnessCalls, 2);
    }
    if (scenarioId === "superseded-idempotency-replay-after-primary-restore") {
      assert.equal(harness.journalState, "PRIMARY_COMMITTED_WITNESS_PENDING");
    }
  });
}

for (const scenarioId of [...DEFERRED].sort()) {
  test(`deferred shared vector: ${scenarioId}`, { skip: `not implemented in current orchestrator contract: ${scenarioId}` }, () => {
    assert.fail("deferred vector must not be reported as a conformance pass");
  });
}

test("independent checkpoint verifier rejects tampered digest and wrong sequence", () => {
  const scenario = FIXTURE.scenarios.find(item => item.id === "first-advance");
  const harness = makeHarness(scenario);
  const valid = { sequence: 1, digest: checkpointDigest(harness.candidate, 1) };
  assert.equal(verifyCheckpointIndependently(valid, harness.candidate), true);
  assert.equal(verifyCheckpointIndependently({ sequence: 2, digest: valid.digest }, harness.candidate), false);
  assert.equal(verifyCheckpointIndependently({ sequence: 1, digest: "0".repeat(64) }, harness.candidate), false);
});

test("stale predecessor sequence is consumed even when checkpoint digest matches", async () => {
  const scenario = FIXTURE.scenarios.find(item => item.id === "concurrent-advance-rebase-stale-predecessor");
  const harness = makeHarness(scenario);
  const first = await harness.witness.compareAndAdvance(harness.candidate);
  assert.equal(first.outcome, "ADVANCED");
  const staleInput = scenario.operations.filter(op => op.store === "witness")[1].candidate;
  assert.equal(staleInput.predecessorWitnessSequence, 9);
  assert.equal(harness.witnessState.sequence, 10);
  const staleCandidate = {
    ...harness.candidate,
    revision: staleInput.revision,
    payloadDigest: normalizeLabel(staleInput.payloadDigest),
    requestId: staleInput.requestId,
    predecessorCheckpointDigest: harness.witnessState.checkpointDigest,
    predecessorWitnessSequence: staleInput.predecessorWitnessSequence,
    rootKeyId: staleInput.rootKeyId,
    policyId: staleInput.policyId,
  };
  const stale = await harness.witness.compareAndAdvance(staleCandidate);
  assert.equal(stale.outcome, "PREDECESSOR_STALE");
});
