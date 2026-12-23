import test from "node:test";
import assert from "node:assert/strict";
import { commitMonotonicRevisionWithWitness, deriveRequestId } from "../security-gate-witness-transaction.js";

const candidate = Object.freeze({
  protocol: "MBREG1",
  registryId: "registry-a",
  trustDomain: "security-gate",
  revision: 7,
  payloadDigest: "a".repeat(64),
  requestId: "mbreg1-25945bbb8bd50e663563af7ddfab62427e2e007733c4bebc7cf583f3f486f833",
  predecessorCheckpointDigest: "b".repeat(64),
  predecessorWitnessSequence: 6,
  rootKeyId: "root-2026",
  policyId: "policy-v1",
});

function harness(overrides = {}) {
  const calls = [];
  const journal = {
    async begin(request) { calls.push(["begin", request.requestId]); return { state: "NEW", requestId: request.requestId }; },
    async markPrimaryCommitted(request) { calls.push(["primary", request.requestId]); },
    async markBothCommitted(request, checkpoint) {
      calls.push(["both", checkpoint.sequence]);
      return { state: "BOTH_COMMITTED", requestId: request.requestId, checkpoint };
    },
    async markWitnessPending(request) { calls.push(["pending", request.requestId]); },
  };
  const primaryStore = {
    async acceptRevision(request) {
      calls.push(["primary-store", request.revision]);
      return { outcome: "ACCEPTED" };
    },
  };
  const witness = {
    async compareAndAdvance(request) {
      calls.push(["witness", request.requestId]);
      return { outcome: "ADVANCED", checkpoint: { sequence: 7, digest: "c".repeat(64) } };
    },
  };
  return {
    calls,
    deps: {
      candidate,
      trustedScope: Object.freeze({ registryId: candidate.registryId, trustDomain: candidate.trustDomain }),
      journal,
      primaryStore,
      witness,
      verifyCheckpoint: async (checkpoint, request) =>
        checkpoint.sequence === request.revision && checkpoint.digest === "c".repeat(64),
      ...overrides,
    },
  };
}

test("rejects caller-chosen requestId before touching any store", async () => {
  const h = harness({
    candidate: Object.freeze({ ...candidate, requestId: "caller-chosen-id" }),
  });
  await assert.rejects(
    commitMonotonicRevisionWithWitness(h.deps),
    /requestId must be derived/,
  );
  assert.deepEqual(h.calls, []);
});

test("derives the exact canonical request ID shared with Python", async () => {
  assert.equal(await deriveRequestId(candidate), candidate.requestId);
});

test("rejects unpaired surrogates in trusted transaction scope before store mutation", async () => {
  const h = harness({
    candidate: Object.freeze({ ...candidate, registryId: "\\ud800" }),
  });
  await assert.rejects(
    commitMonotonicRevisionWithWitness(h.deps),
    /registryId and trustDomain/,
  );
  assert.deepEqual(h.calls, []);
});

test("authorizes only after primary and independently verified witness commits", async () => {
  const h = harness();
  const result = await commitMonotonicRevisionWithWitness(h.deps);
  assert.equal(result.state, "BOTH_COMMITTED");
  assert.deepEqual(h.calls.map(call => call[0]), [
    "begin", "primary-store", "primary", "witness", "both",
  ]);
});

test("fails closed when the witness is unavailable after primary commit", async () => {
  const h = harness({ witness: { compareAndAdvance: async () => { throw new Error("witness offline"); } } });
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /witness offline/);
  assert.ok(h.calls.some(call => call[0] === "primary"));
  assert.ok(h.calls.some(call => call[0] === "pending"));
  assert.ok(!h.calls.some(call => call[0] === "both"));
});

test("rejects a checkpoint that does not match the candidate", async () => {
  const h = harness({ verifyCheckpoint: async () => false });
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /checkpoint verification failed/);
  assert.ok(!h.calls.some(call => call[0] === "both"));
});

test("requires a transaction journal and independent witness", async () => {
  const h = harness({ journal: undefined });
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /journal/);
  const w = harness({ witness: undefined });
  await assert.rejects(commitMonotonicRevisionWithWitness(w.deps), /witness/);
});

test("does not authorize a superseded witness request", async () => {
  const h = harness({
    witness: { compareAndAdvance: async () => ({ outcome: "SUPERSEDED" }) },
  });
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /SUPERSEDED/);
  assert.ok(!h.calls.some(call => call[0] === "both"));
});

test("retries a witness-pending transaction without advancing primary twice", async () => {
  const h = harness();
  let primaryCalls = 0;
  let witnessCalls = 0;
  h.deps.primaryStore = { async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; } };
  h.deps.witness = { async compareAndAdvance() {
    witnessCalls += 1;
    if (witnessCalls === 1) throw new Error("temporary witness outage");
    return { outcome: "IDEMPOTENT", checkpoint: { sequence: 7, digest: "c".repeat(64) } };
  } };
  let journalState = "NEW";
  h.deps.journal = {
    async begin() { return { state: journalState, requestId: candidate.requestId }; },
    async markPrimaryCommitted() { journalState = "PRIMARY_COMMITTED_WITNESS_PENDING"; },
    async markWitnessPending() { journalState = "PRIMARY_COMMITTED_WITNESS_PENDING"; },
    async markBothCommitted(request, checkpoint) {
      journalState = "BOTH_COMMITTED";
      return { state: journalState, requestId: request.requestId, checkpoint };
    },
  };
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /temporary witness outage/);
  const retry = await commitMonotonicRevisionWithWitness(h.deps);
  assert.equal(retry.state, "BOTH_COMMITTED");
  assert.equal(primaryCalls, 1);
  assert.equal(witnessCalls, 2);
});

test("replays a durable BOTH_COMMITTED journal record without mutating either store", async () => {
  const h = harness();
  let primaryCalls = 0;
  let witnessCalls = 0;
  h.deps.primaryStore = { async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; } };
  h.deps.witness = { async compareAndAdvance() { witnessCalls += 1; throw new Error("must not be called"); } };
  const checkpoint = { sequence: 7, digest: "c".repeat(64) };
  h.deps.journal = {
    async begin() { return { state: "BOTH_COMMITTED", requestId: candidate.requestId, checkpoint }; },
    async markPrimaryCommitted() { throw new Error("must not be called"); },
    async markWitnessPending() { throw new Error("must not be called"); },
    async markBothCommitted() { throw new Error("must not be called"); },
  };
  const result = await commitMonotonicRevisionWithWitness(h.deps);
  assert.equal(result.state, "BOTH_COMMITTED");
  assert.equal(primaryCalls, 0);
  assert.equal(witnessCalls, 0);
});


test("rejects candidate scope mismatch before touching any store", async () => {
  const h = harness();
  h.deps.trustedScope = Object.freeze({ registryId: "registry-other", trustDomain: "security-gate" });
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /trusted verifier scope/);
  assert.deepEqual(h.calls, []);
});

test("resumes PRIMARY_COMMITTED_WITNESS_PENDING without re-advancing primary", async () => {
  const h = harness();
  let primaryCalls = 0;
  h.deps.primaryStore = { async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; } };
  h.deps.journal = {
    async begin() { return { state: "PRIMARY_COMMITTED_WITNESS_PENDING", requestId: candidate.requestId }; },
    async markPrimaryCommitted() { throw new Error("must not be called"); },
    async markWitnessPending() {},
    async markBothCommitted(request, checkpoint) {
      return { state: "BOTH_COMMITTED", requestId: request.requestId, checkpoint };
    },
  };
  const result = await commitMonotonicRevisionWithWitness(h.deps);
  assert.equal(result.state, "BOTH_COMMITTED");
  assert.equal(primaryCalls, 0);
});

test("rejects a BOTH_COMMITTED journal record for another request", async () => {
  const h = harness();
  h.deps.journal = {
    async begin() { return { state: "BOTH_COMMITTED", requestId: "different-request",
      checkpoint: { sequence: 7, digest: "c".repeat(64) } }; },
    async markPrimaryCommitted() { throw new Error("must not be called"); },
    async markWitnessPending() { throw new Error("must not be called"); },
    async markBothCommitted() { throw new Error("must not be called"); },
  };
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /journaled transaction identity/);
});

test("rejects a finalized journal record with an invalid checkpoint", async () => {
  const h = harness({ verifyCheckpoint: async () => false });
  h.deps.journal = {
    async begin() { return { state: "BOTH_COMMITTED", requestId: candidate.requestId,
      checkpoint: { sequence: 7, digest: "c".repeat(64) } }; },
    async markPrimaryCommitted() { throw new Error("must not be called"); },
    async markWitnessPending() { throw new Error("must not be called"); },
    async markBothCommitted() { throw new Error("must not be called"); },
  };
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /journaled checkpoint verification failed/);
});

test("rejects unknown journal states before touching stores", async () => {
  const h = harness();
  h.deps.journal = { ...h.deps.journal, async begin() { return { state: "UNKNOWN" }; } };
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /unknown or unsafe transaction state/);
  assert.ok(!h.calls.some(call => call[0] === "primary-store"));
});

test("rejects mismatched finalization records", async () => {
  const h = harness();
  h.deps.journal = {
    ...h.deps.journal,
    async markBothCommitted() { return { state: "BOTH_COMMITTED", requestId: "other-request" }; },
  };
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /did not durably confirm/);
});


test("rejects a journal finalization that records a different witness checkpoint", async () => {
  const h = harness();
  h.deps.journal = {
    ...h.deps.journal,
    async markBothCommitted(request) {
      return {
        state: "BOTH_COMMITTED",
        requestId: request.requestId,
        checkpoint: { sequence: 7, digest: "d".repeat(64) },
      };
    },
  };
  await assert.rejects(commitMonotonicRevisionWithWitness(h.deps), /exact BOTH_COMMITTED checkpoint/);
});
