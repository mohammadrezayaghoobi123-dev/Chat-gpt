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

function normalizedState(value, witness = false) {
  const result = {
    revision: value.revision,
    payloadDigest: value.payloadDigest ? digest(value.payloadDigest) : null,
  };
  if (witness) {
    result.sequence = value.sequence;
    result.checkpointDigest = digest(value.checkpointDigest);
  }
  return result;
}

function makeHarness(scenario) {
  const primaryState = { ...scenario.initial.primary };
  const witnessState = { ...scenario.initial.witness };
  let journalState = "NEW";
  let journalCheckpoint = null;
  let primaryCalls = 0;
  let witnessCalls = 0;
  const primaryOp = scenario.operations.find(op => op.store === "primary");
  const witnessOps = scenario.operations.filter(op => op.store === "witness");
  const witnessCandidate = witnessOps[0]?.candidate ?? {};
  const identity = FIXTURE.defaultIdentity;
  const predecessor = witnessCandidate.expectedPreviousCheckpointDigest;
  const candidate = Object.freeze({
    protocol: identity.protocol,
    registryId: identity.registryId,
    trustDomain: identity.trustDomain,
    revision: primaryOp.candidate.revision,
    payloadDigest: digest(primaryOp.candidate.payloadDigest),
    requestId: witnessCandidate.requestId ?? `vector-${scenario.id}`,
    predecessorCheckpointDigest: predecessor == null || predecessor === "GENESIS" ? null : digest(predecessor),
    predecessorWitnessSequence: witnessState.sequence,
    rootKeyId: primaryOp.candidate.rootKeyId ?? FIXTURE.defaultRootKeyId,
    policyId: primaryOp.candidate.policyId ?? FIXTURE.defaultPolicyId,
  });

  const primaryStore = {
    async acceptRevision() {
      primaryCalls += 1;
      const outcome = primaryOp.result;
      if (outcome === "ACCEPTED") {
        primaryState.revision = candidate.revision;
        primaryState.payloadDigest = primaryOp.candidate.payloadDigest;
      }
      return { outcome };
    },
  };
  const witness = {
    async compareAndAdvance() {
      const operation = witnessOps[Math.min(witnessCalls, witnessOps.length - 1)];
      witnessCalls += 1;
      if (operation.result === "WITNESS_UNAVAILABLE") throw new Error("fixture witness unavailable");
      const checkpoint = operation.checkpoint;
      if (operation.result === "ADVANCED" && checkpoint) {
        witnessState.revision = checkpoint.revision;
        witnessState.payloadDigest = checkpoint.payloadDigest;
        witnessState.sequence = checkpoint.sequence;
        witnessState.checkpointDigest = checkpoint.checkpointDigest;
      }
      return {
        outcome: operation.result,
        checkpoint: checkpoint ? {
          sequence: checkpoint.sequence,
          digest: digest(checkpoint.checkpointDigest),
        } : undefined,
      };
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
  const checkpointVector = witnessOps.find(op => op.checkpoint)?.checkpoint;
  const expectedCheckpoint = checkpointVector ? {
    sequence: checkpointVector.sequence,
    digest: digest(checkpointVector.checkpointDigest),
  } : null;
  const deps = {
    candidate,
    trustedScope: Object.freeze({ registryId: identity.registryId, trustDomain: identity.trustDomain }),
    primaryStore,
    witness,
    journal,
    verifyCheckpoint: async value => JSON.stringify(value) === JSON.stringify(expectedCheckpoint),
  };
  return {
    run: () => commitMonotonicRevisionWithWitness(deps),
    primaryState,
    witnessState,
    get journalState() { return journalState; },
    get primaryCalls() { return primaryCalls; },
    get witnessCalls() { return witnessCalls; },
  };
}

test("shared fixture partition is explicit and complete", () => {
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
      await assert.rejects(harness.run(), /fixture witness unavailable/);
      result = await harness.run();
    } else if (expected.authorization) {
      result = await harness.run();
    } else {
      await assert.rejects(harness.run());
    }

    assert.equal(result !== null, expected.authorization);
    if (result) assert.equal(result.state, "BOTH_COMMITTED");
    assert.equal(harness.primaryState.revision, expected.expectedPrimaryState.revision);
    assert.equal(
      harness.primaryState.payloadDigest ? digest(harness.primaryState.payloadDigest) : null,
      expected.expectedPrimaryState.payloadDigest ? digest(expected.expectedPrimaryState.payloadDigest) : null,
    );
    assert.equal(harness.witnessState.revision, expected.expectedWitnessState.revision);
    assert.equal(
      harness.witnessState.payloadDigest ? digest(harness.witnessState.payloadDigest) : null,
      expected.expectedWitnessState.payloadDigest ? digest(expected.expectedWitnessState.payloadDigest) : null,
    );
    assert.equal(harness.witnessState.sequence, expected.expectedWitnessState.sequence);
    assert.equal(
      digest(harness.witnessState.checkpointDigest),
      digest(expected.expectedWitnessState.checkpointDigest),
    );

    if (scenarioId === "primary-commit-witness-unavailable-then-exact-retry") {
      assert.equal(harness.primaryCalls, 1);
      assert.equal(harness.witnessCalls, 2);
    }
    if (scenarioId === "superseded-idempotency-replay-after-primary-restore") {
      assert.equal(harness.journalState, "PRIMARY_COMMITTED_WITNESS_PENDING");
    }
  });
}

test("deferred vectors are not misreported as conformant", () => {
  assert.equal(EXECUTABLE.size, 6);
  assert.equal(DEFERRED.size, 6);
});
