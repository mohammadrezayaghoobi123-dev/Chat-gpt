import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  acceptMonotonicRevision,
  MonotonicRevisionRejectedError,
} from "../security-gate-monotonic-revision-store.js";

function createMemoryStore() {
  const floors = new Map();
  let tail = Promise.resolve();
  return {
    async acceptRevision(candidate) {
      let release;
      const previous = tail;
      tail = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        const key = JSON.stringify([candidate.registryId, candidate.trustDomain]);
        const current = floors.get(key) ?? null;
        if (current === null) {
          floors.set(key, candidate);
          return { outcome: "ACCEPTED" };
        }
        if (candidate.revision < current.revision) {
          return { outcome: "ROLLBACK_REJECTED" };
        }
        if (candidate.revision === current.revision) {
          return { outcome: candidate.payloadDigest === current.payloadDigest
            ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED" };
        }
        floors.set(key, candidate);
        return { outcome: "ACCEPTED" };
      } finally {
        release();
      }
    },
    inspect: (scope = scopeA) => floors.get(JSON.stringify([scope.registryId, scope.trustDomain])) ?? null,
  };
}

const scopeA = Object.freeze({ registryId: "registry-a", trustDomain: "security-gate" });
const digestA = "a".repeat(64);
const digestB = "b".repeat(64);
const accept = (store, revision, digest) => acceptMonotonicRevision(store, scopeA, revision, digest);

test("accepts first revision and advances only to a higher revision", async () => {
  const store = createMemoryStore();
  assert.equal((await accept(store, 1, digestA)).outcome, "ACCEPTED");
  assert.equal((await accept(store, 2, digestB)).outcome, "ACCEPTED");
  assert.equal(store.inspect().revision, 2);
});

test("rejects lower revision without changing the floor", async () => {
  const store = createMemoryStore();
  await accept(store, 4, digestA);
  await assert.rejects(
    accept(store, 3, digestB),
    error => error instanceof MonotonicRevisionRejectedError && error.outcome === "ROLLBACK_REJECTED",
  );
  assert.equal(store.inspect().revision, 4);
});

test("same revision and digest is idempotent", async () => {
  const store = createMemoryStore();
  await accept(store, 4, digestA);
  assert.equal((await accept(store, 4, digestA)).outcome, "IDEMPOTENT");
});

test("same revision with different digest is equivocation", async () => {
  const store = createMemoryStore();
  await accept(store, 4, digestA);
  await assert.rejects(
    accept(store, 4, digestB),
    error => error instanceof MonotonicRevisionRejectedError && error.outcome === "EQUIVOCATION_REJECTED",
  );
  assert.equal(store.inspect().payloadDigest, digestA);
});

test("concurrent candidates linearize to one floor without regression", async () => {
  const store = createMemoryStore();
  const outcomes = await Promise.allSettled([
    accept(store, 7, digestA),
    accept(store, 5, digestB),
    accept(store, 6, "c".repeat(64)),
  ]);
  const accepted = outcomes.filter(item => item.status === "fulfilled");
  const rejected = outcomes.filter(item => item.status === "rejected");
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].value.outcome, "ACCEPTED");
  assert.equal(accepted[0].value.revision, 7);
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every(item =>
    item.reason instanceof MonotonicRevisionRejectedError &&
    item.reason.outcome === "ROLLBACK_REJECTED"));
  assert.equal(store.inspect().revision, 7);
});

test("snapshots a backend outcome once before deciding authorization", async () => {
  let reads = 0;
  const store = {
    async acceptRevision() {
      const result = {};
      Object.defineProperty(result, "outcome", {
        get() {
          reads += 1;
          return reads === 1 ? "ACCEPTED" : "ROLLBACK_REJECTED";
        },
      });
      return result;
    },
  };
  const result = await accept(store, 1, digestA);
  assert.equal(result.outcome, "ACCEPTED");
  assert.equal(reads, 1);
});

test("storage errors propagate and fail closed", async () => {
  const failure = new Error("storage unavailable");
  const store = { acceptRevision: async () => { throw failure; } };
  await assert.rejects(accept(store, 1, digestA), error => error === failure);
});

test("rejects malformed inputs and invalid backend outcomes", async () => {
  const store = createMemoryStore();
  await assert.rejects(accept(null, 1, digestA), /must implement acceptRevision/);
  await assert.rejects(accept({}, 1, digestA), /must implement acceptRevision/);
  for (const badRevision of [0, -1, 1.5, "1", 2 ** 53, Number.NaN]) {
    await assert.rejects(accept(store, badRevision, digestA), /positive safe integer/);
  }
  for (const badDigest of ["A".repeat(64), 123, null, "f".repeat(63)]) {
    await assert.rejects(accept(store, 1, badDigest), /lowercase SHA-256/);
  }
  await assert.rejects(
    accept({ acceptRevision: async () => ({ outcome: "OK" }) }, 1, digestA),
    /invalid outcome/,
  );
});

test("concurrent exact replays produce one acceptance and idempotent followers", async () => {
  const store = createMemoryStore();
  const results = await Promise.all([
    accept(store, 8, digestA),
    accept(store, 8, digestA),
    accept(store, 8, digestA),
  ]);
  assert.deepEqual(results.map(item => item.outcome), ["ACCEPTED", "IDEMPOTENT", "IDEMPOTENT"]);
  assert.equal(store.inspect().revision, 8);
});

test("consumes the shared MBREG1 monotonic-store conformance vectors", async () => {
  const fixture = JSON.parse(readFileSync(
    new URL("./fixtures/mbreg1-monotonic-revision-store-v1.json", import.meta.url),
    "utf8",
  ));
  assert.equal(fixture.contract, "MBREG1-MonotonicRevisionStore-v1");

  for (const vector of fixture.cases) {
    const store = createMemoryStore();
    if (vector.initialState !== null) {
      const seeded = await acceptMonotonicRevision(
        store,
        scopeA,
        vector.initialState.revision,
        vector.initialState.payloadDigest,
      );
      assert.equal(seeded.outcome, "ACCEPTED", vector.id);
    }
    for (const operation of vector.operations) {
      const result = await acceptMonotonicRevision(
        store,
        scopeA,
        operation.revision,
        operation.payloadDigest,
      ).then(
        value => value.outcome,
        error => error instanceof MonotonicRevisionRejectedError ? error.outcome : Promise.reject(error),
      );
      assert.equal(result, operation.expectedOutcome, vector.id);
    }
    const finalState = store.inspect();
    assert.deepEqual(finalState && {
      revision: finalState.revision,
      payloadDigest: finalState.payloadDigest,
    }, vector.expectedFinalState, vector.id);
  }

  for (const vector of fixture.invalidInputs) {
    const store = createMemoryStore();
    await assert.rejects(
      accept(store, vector.revision, vector.payloadDigest),
      TypeError,
      vector.id,
    );
    assert.equal(store.inspect(), null, vector.id);
  }

  for (const [index, linearization] of fixture.concurrencyRequirement.allowedLinearizations.entries()) {
    const store = createMemoryStore();
    await accept(store, 7, digestA);
    for (const operation of linearization) {
      const outcome = await acceptMonotonicRevision(
        store,
        scopeA,
        operation.revision,
        operation.payloadDigest,
      ).then(
        value => value.outcome,
        error => error instanceof MonotonicRevisionRejectedError ? error.outcome : Promise.reject(error),
      );
      assert.equal(outcome, operation.outcome, `linearization ${index}`);
    }
    const finalState = store.inspect();
    assert.deepEqual(
      finalState && { revision: finalState.revision, payloadDigest: finalState.payloadDigest },
      fixture.concurrencyRequirement.requiredFinalState,
      `linearization ${index}`,
    );
  }
});



test("isolates identical revisions across registry and trust-domain scopes", async () => {
  const store = createMemoryStore();
  const scopeB = Object.freeze({ registryId: "registry-b", trustDomain: "security-gate" });
  const scopeC = Object.freeze({ registryId: "registry-a", trustDomain: "other-domain" });
  assert.equal((await acceptMonotonicRevision(store, scopeA, 5, digestA)).outcome, "ACCEPTED");
  assert.equal((await acceptMonotonicRevision(store, scopeB, 5, digestB)).outcome, "ACCEPTED");
  assert.equal((await acceptMonotonicRevision(store, scopeC, 5, digestB)).outcome, "ACCEPTED");
  assert.equal(store.inspect(scopeA).payloadDigest, digestA);
  assert.equal(store.inspect(scopeB).payloadDigest, digestB);
  assert.equal(store.inspect(scopeC).payloadDigest, digestB);
});
