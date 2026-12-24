import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { commitMonotonicRevisionWithWitness, deriveRequestId } from "../security-gate-witness-transaction.js";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/mbreg1-witness-transaction-v2.json", import.meta.url), "utf8"));
const EXECUTABLE = new Set([
  "first-advance",
  "exact-idempotent-current-head",
  "superseded-idempotency-replay-after-primary-restore",
  "primary-commit-witness-unavailable-then-exact-retry",
  "lower-revision-after-current-head",
  "same-revision-different-digest",
  "concurrent-advance-rebase-stale-predecessor",
  "policy-mismatch-rejected-before-store-mutation",
]);
const DEFERRED = new Set([
  "root-key-rotation-preserves-floor",
  "primary-restored-below-witness",
  "witness-restored-below-primary",
  "both-stores-restored-below-independent-checkpoint",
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

async function makeHarness(scenario) {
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
  const candidateInput = {
    protocol: identity.protocol,
    registryId: identity.registryId,
    trustDomain: identity.trustDomain,
    revision: primaryInput.revision,
    payloadDigest: normalizeLabel(primaryInput.payloadDigest),
    requestId: witnessInput.requestId ?? "pending",
    predecessorCheckpointDigest: predecessor == null || predecessor === "GENESIS" ? null : normalizeLabel(predecessor),
    predecessorWitnessSequence: witnessInput.predecessorWitnessSequence ?? 0,
    rootKeyId: primaryInput.rootKeyId ?? FIXTURE.defaultRootKeyId,
    policyId: primaryInput.policyId ?? FIXTURE.defaultPolicyId,
  };
  const candidate = Object.freeze({
    ...candidateInput,
    requestId: witnessInput.requestId ?? await deriveRequestId(candidateInput),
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
    async compareAndAdvance(request) {
      const operation = witnessOps[Math.min(witnessCalls, witnessOps.length - 1)];
      witnessCalls += 1;
      const current = witnessState;
      if (operation.result === "WITNESS_UNAVAILABLE") {
        const currentDigest = current.checkpointDigest === "GENESIS"
          ? null : normalizeLabel(current.checkpointDigest);
        assert.equal(request.predecessorCheckpointDigest, currentDigest);
        assert.equal(request.predecessorWitnessSequence, current.sequence);
        throw new Error("WITNESS_UNAVAILABLE");
      }

      let outcome;
      if (request.revision < current.revision) {
        outcome = "SUPERSEDED";
      } else if (request.revision === current.revision) {
        const exact = request.payloadDigest === current.payloadDigest &&
          request.requestId === current.requestId &&
          request.predecessorCheckpointDigest === (current.predecessorCheckpointDigest == null || current.predecessorCheckpointDigest === "GENESIS" ? null : normalizeLabel(current.predecessorCheckpointDigest)) &&
          request.predecessorWitnessSequence === current.predecessorWitnessSequence &&
          request.rootKeyId === current.rootKeyId &&
          request.policyId === current.policyId;
        outcome = exact ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED";
      } else {
        const currentDigest = current.checkpointDigest === "GENESIS"
          ? null : normalizeLabel(current.checkpointDigest);
        const predecessorMatches = request.predecessorCheckpointDigest === currentDigest &&
          request.predecessorWitnessSequence === current.sequence;
        outcome = predecessorMatches ? "ADVANCED" : "PREDECESSOR_STALE";
      }
      assert.equal(outcome, operation.result, "witness outcome must be derived from current head and candidate");

      if (outcome === "SUPERSEDED") return { outcome };
      let sequence;
      if (outcome === "ADVANCED") {
        sequence = current.sequence + 1;
        current.revision = request.revision;
        current.payloadDigest = request.payloadDigest;
        current.sequence = sequence;
        current.checkpointDigest = checkpointDigest(request, sequence);
        current.requestId = request.requestId;
        current.predecessorCheckpointDigest = request.predecessorCheckpointDigest;
        current.predecessorWitnessSequence = request.predecessorWitnessSequence;
        current.rootKeyId = request.rootKeyId;
        current.policyId = request.policyId;
      } else {
        sequence = current.sequence;
      }
      return { outcome, checkpoint: { sequence, digest: checkpointDigest(request, sequence) } };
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

test("all shared witness request IDs are derived from canonical transaction tuples", async () => {
  for (const scenario of FIXTURE.scenarios) {
    for (const operation of scenario.operations) {
      if (operation.store !== "witness" || operation.operation !== "advance") continue;
      const value = operation.candidate;
      if (!value.requestId) continue;
      const predecessor = value.expectedPreviousCheckpointDigest;
      const candidate = {
        protocol: FIXTURE.defaultIdentity.protocol,
        registryId: FIXTURE.defaultIdentity.registryId,
        trustDomain: FIXTURE.defaultIdentity.trustDomain,
        revision: value.revision,
        payloadDigest: normalizeLabel(value.payloadDigest),
        requestId: value.requestId,
        predecessorCheckpointDigest: predecessor == null || predecessor === "GENESIS" ? null : normalizeLabel(predecessor),
        predecessorWitnessSequence: value.predecessorWitnessSequence ?? 0,
        rootKeyId: value.rootKeyId ?? FIXTURE.defaultRootKeyId,
        policyId: value.policyId ?? FIXTURE.defaultPolicyId,
      };
      assert.equal(candidate.requestId, await deriveRequestId(candidate), `${scenario.id} step ${operation.step}`);
    }
  }
});


test("deferred vectors retain explicit cryptographic and restore-evidence gates", () => {
  const byId = new Map(FIXTURE.scenarios.map(scenario => [scenario.id, scenario]));
  const rotation = byId.get("root-key-rotation-preserves-floor");
  assert.ok(DEFERRED.has(rotation.id));
  const rotationOperation = rotation.operations.find(operation => operation.operation === "rotateRootKey");
  assert.equal(
    rotationOperation.candidate.rotationProof,
    "VALID_OLD_KEY_SIGNATURE_AND_NEW_KEY_PROOF_OF_POSSESSION",
    "symbolic proof label is not a cryptographic signature or proof of possession",
  );
  assert.match(rotationOperation.checkpoint.checkpointDigest, /^checkpoint-/);

  const primaryRestore = byId.get("primary-restored-below-witness");
  assert.ok(DEFERRED.has(primaryRestore.id));
  assert.equal(primaryRestore.initial.primary.restored, true);
  assert.ok(primaryRestore.initial.witness.revision > primaryRestore.initial.primary.revision);
  assert.equal(primaryRestore.expected.incident, "RESTORE_DETECTED");
  assert.equal(primaryRestore.expected.staleAuthorization, false);

  const witnessRestore = byId.get("witness-restored-below-primary");
  assert.ok(DEFERRED.has(witnessRestore.id));
  assert.equal(witnessRestore.expected.verifierState, "RECONCILIATION_REQUIRED");
  assert.equal(witnessRestore.expected.authorization, false);
  assert.equal(witnessRestore.operations.at(-1).result, "LOCKED_RECOVERY_REQUIRED");

  const correlatedRestore = byId.get("both-stores-restored-below-independent-checkpoint");
  assert.ok(DEFERRED.has(correlatedRestore.id));
  assert.ok(correlatedRestore.initial.independentAudit.highestObservedRevision >
    correlatedRestore.initial.primary.revision);
  assert.match(correlatedRestore.initial.independentAudit.checkpointDigest, /^checkpoint-/,
    "fixture checkpoint label is not independent signed audit evidence");
  assert.equal(correlatedRestore.expected.verifierState, "RECONCILIATION_REQUIRED");
  assert.equal(correlatedRestore.expected.authorization, false);
  assert.equal(correlatedRestore.operations.at(-1).result, "LOCKED_RECOVERY_REQUIRED");
});

test("shared fixture partition matches all twelve scenario ids", () => {
  const ids = new Set(FIXTURE.scenarios.map(scenario => scenario.id));
  assert.equal(ids.size, 12);
  assert.deepEqual(new Set([...EXECUTABLE, ...DEFERRED]), ids);
  assert.equal([...EXECUTABLE].filter(id => DEFERRED.has(id)).length, 0);
});

for (const scenarioId of [...EXECUTABLE].filter(id => ![
  "concurrent-advance-rebase-stale-predecessor",
  "policy-mismatch-rejected-before-store-mutation",
].includes(id)).sort()) {
  test(`shared vector executes against real B orchestrator: ${scenarioId}`, async () => {
    const scenario = FIXTURE.scenarios.find(item => item.id === scenarioId);
    const harness = await makeHarness(scenario);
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

test("independent checkpoint verifier rejects tampered digest and wrong sequence", async () => {
  const scenario = FIXTURE.scenarios.find(item => item.id === "first-advance");
  const harness = await makeHarness(scenario);
  const valid = { sequence: 1, digest: checkpointDigest(harness.candidate, 1) };
  assert.equal(verifyCheckpointIndependently(valid, harness.candidate), true);
  assert.equal(verifyCheckpointIndependently({ sequence: 2, digest: valid.digest }, harness.candidate), false);
  assert.equal(verifyCheckpointIndependently({ sequence: 1, digest: "0".repeat(64) }, harness.candidate), false);
});

test("stale predecessor sequence is consumed even when checkpoint digest matches", async () => {
  const scenario = FIXTURE.scenarios.find(item => item.id === "concurrent-advance-rebase-stale-predecessor");
  const harness = await makeHarness(scenario);
  const first = await harness.witness.compareAndAdvance(harness.candidate);
  assert.equal(first.outcome, "ADVANCED");
  const staleInput = scenario.operations.filter(op => op.store === "witness")[1].candidate;
  assert.equal(staleInput.predecessorWitnessSequence, 9);
  assert.equal(harness.witnessState.sequence, 10);
  const staleCandidateInput = {
    ...harness.candidate,
    requestId: "pending",
    revision: staleInput.revision,
    payloadDigest: normalizeLabel(staleInput.payloadDigest),
    predecessorCheckpointDigest: harness.witnessState.checkpointDigest,
    predecessorWitnessSequence: staleInput.predecessorWitnessSequence,
    rootKeyId: staleInput.rootKeyId,
    policyId: staleInput.policyId,
  };
  const staleCandidate = Object.freeze({
    ...staleCandidateInput,
    requestId: await deriveRequestId(staleCandidateInput),
  });
  const stale = await harness.witness.compareAndAdvance(staleCandidate);
  assert.equal(stale.outcome, "PREDECESSOR_STALE");
});

test("concurrent advance, stale predecessor rejection, and exact rebase vector", async () => {
  const scenario = FIXTURE.scenarios.find(item => item.id === "concurrent-advance-rebase-stale-predecessor");
  const harness = await makeHarness(scenario);
  const primaryOps = scenario.operations.filter(op => op.store === "primary");
  const witnessOps = scenario.operations.filter(op => op.store === "witness");
  const records = new Map();
  const primaryCalls = [];
  const primaryStore = {
    async acceptRevision(request) {
      let outcome;
      if (request.revision < harness.primaryState.revision) {
        outcome = "ROLLBACK_REJECTED";
      } else if (request.revision === harness.primaryState.revision) {
        outcome = request.payloadDigest === harness.primaryState.payloadDigest
          ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED";
      } else {
        outcome = "ACCEPTED";
        harness.primaryState.revision = request.revision;
        harness.primaryState.payloadDigest = request.payloadDigest;
      }
      primaryCalls.push(outcome);
      return { outcome };
    },
  };
  const journal = {
    async begin(request) {
      if (!records.has(request.requestId)) {
        records.set(request.requestId, { state: "NEW", requestId: request.requestId, checkpoint: null });
      }
      return { ...records.get(request.requestId) };
    },
    async markPrimaryCommitted(request) {
      records.get(request.requestId).state = "PRIMARY_COMMITTED_WITNESS_PENDING";
    },
    async markWitnessPending(request) {
      records.get(request.requestId).state = "PRIMARY_COMMITTED_WITNESS_PENDING";
    },
    async markBothCommitted(request, checkpoint) {
      const record = records.get(request.requestId);
      record.state = "BOTH_COMMITTED";
      record.checkpoint = checkpoint;
      return { ...record };
    },
  };
  const makeCandidate = (primaryOperation, witnessOperation, predecessorOverride = "USE_FIXTURE") => {
    const p = primaryOperation.candidate;
    const w = witnessOperation.candidate;
    return Object.freeze({
      protocol: FIXTURE.defaultIdentity.protocol,
      registryId: FIXTURE.defaultIdentity.registryId,
      trustDomain: FIXTURE.defaultIdentity.trustDomain,
      revision: p.revision,
      payloadDigest: normalizeLabel(p.payloadDigest),
      requestId: w.requestId,
      predecessorCheckpointDigest: predecessorOverride === "USE_FIXTURE"
        ? normalizeLabel(w.expectedPreviousCheckpointDigest)
        : predecessorOverride,
      predecessorWitnessSequence: w.predecessorWitnessSequence,
      rootKeyId: p.rootKeyId,
      policyId: p.policyId,
    });
  };
  const base = {
    trustedScope: Object.freeze({
      registryId: FIXTURE.defaultIdentity.registryId,
      trustDomain: FIXTURE.defaultIdentity.trustDomain,
    }),
    primaryStore,
    witness: harness.witness,
    journal,
    verifyCheckpoint: async value => verifyCheckpointIndependently(value, harness.candidate),
  };
  const candidateJ10 = makeCandidate(primaryOps[0], witnessOps[0]);
  const first = await commitMonotonicRevisionWithWitness({
    ...base,
    candidate: candidateJ10,
    verifyCheckpoint: async value => verifyCheckpointIndependently(value, candidateJ10),
  });
  assert.equal(first.state, "BOTH_COMMITTED");
  assert.equal(records.get(candidateJ10.requestId).state, "BOTH_COMMITTED");

  const candidateK11Old = makeCandidate(primaryOps[1], witnessOps[1]);
  await assert.rejects(
    commitMonotonicRevisionWithWitness({
      ...base,
      candidate: candidateK11Old,
      verifyCheckpoint: async value => verifyCheckpointIndependently(value, candidateK11Old),
    }),
    /PREDECESSOR_STALE/,
  );
  assert.equal(records.get(candidateK11Old.requestId).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
  assert.equal(records.get(candidateK11Old.requestId).checkpoint, null);

  const rebasedInput = witnessOps[2].candidate;
  assert.equal(rebasedInput.predecessorWitnessSequence, 10);
  assert.equal(harness.witnessState.sequence, 10);
  assert.equal(
    rebasedInput.expectedPreviousCheckpointDigest,
    records.get(candidateJ10.requestId).checkpoint.digest,
  );
  const candidateK11Rebased = makeCandidate(primaryOps[1], witnessOps[2]);
  const final = await commitMonotonicRevisionWithWitness({
    ...base,
    candidate: candidateK11Rebased,
    verifyCheckpoint: async value => verifyCheckpointIndependently(value, candidateK11Rebased),
  });
  assert.equal(final.state, "BOTH_COMMITTED");
  assert.equal(records.get(candidateK11Rebased.requestId).state, "BOTH_COMMITTED");
  assert.deepEqual(primaryCalls, ["ACCEPTED", "ACCEPTED", "IDEMPOTENT"]);
  assert.equal(harness.witnessCalls, 3);
  assert.equal(harness.primaryState.revision, scenario.expected.expectedPrimaryState.revision);
  assert.equal(
    harness.primaryState.payloadDigest,
    normalizeLabel(scenario.expected.expectedPrimaryState.payloadDigest),
  );
  assert.equal(harness.witnessState.revision, scenario.expected.expectedWitnessState.revision);
  assert.equal(
    harness.witnessState.payloadDigest,
    normalizeLabel(scenario.expected.expectedWitnessState.payloadDigest),
  );
  assert.equal(harness.witnessState.sequence, scenario.expected.expectedWitnessState.sequence);
  assert.equal(
    harness.witnessState.checkpointDigest,
    checkpointDigest(candidateK11Rebased, scenario.expected.expectedWitnessState.sequence),
  );
  assert.equal(scenario.expected.oldRequestIdAuthorization, false);
  assert.equal(records.get(candidateK11Old.requestId).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
});


for (const invalidRecord of [
  {
    label: "unknown journal state",
    record: { state: "RECOVERY_PENDING_UNKNOWN", requestId: "MATCH_CANDIDATE" },
    expectedError: /unknown or unsafe transaction state/,
  },
  {
    label: "journal request identity mismatch",
    record: { state: "NEW", requestId: "mbreg1-identity-mismatch" },
    expectedError: /journaled transaction identity does not match this request/,
  },
]) {
  test(`fail closed before store mutation when journal returns ${invalidRecord.label}`, async () => {
    const scenario = FIXTURE.scenarios.find(item => item.id === "first-advance");
    const harness = await makeHarness(scenario);
    let primaryCalls = 0;
    let witnessCalls = 0;
    const candidate = harness.candidate;
    const record = {
      ...invalidRecord.record,
      requestId: invalidRecord.record.requestId === "MATCH_CANDIDATE"
        ? candidate.requestId
        : invalidRecord.record.requestId,
    };
    const journal = {
      async begin() { return record; },
      async markPrimaryCommitted() { throw new Error("must not mutate journal after invalid begin record"); },
      async markWitnessPending() { throw new Error("must not mutate journal after invalid begin record"); },
      async markBothCommitted() { throw new Error("must not finalize an invalid journal record"); },
    };

    await assert.rejects(
      commitMonotonicRevisionWithWitness({
        candidate,
        trustedScope: Object.freeze({
          registryId: FIXTURE.defaultIdentity.registryId,
          trustDomain: FIXTURE.defaultIdentity.trustDomain,
        }),
        primaryStore: {
          async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; },
        },
        witness: {
          async compareAndAdvance() { witnessCalls += 1; return { outcome: "ADVANCED" }; },
        },
        journal,
        verifyCheckpoint: async () => false,
      }),
      invalidRecord.expectedError,
    );

    assert.equal(primaryCalls, 0, "invalid journal evidence must not reach the primary store");
    assert.equal(witnessCalls, 0, "invalid journal evidence must not reach the witness store");
  });
}
