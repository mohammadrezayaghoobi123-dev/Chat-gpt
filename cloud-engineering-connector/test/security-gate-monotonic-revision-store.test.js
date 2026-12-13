import test from "node:test";
import assert from "node:assert/strict";
import { acceptMonotonicRevision } from "../security-gate-monotonic-revision-store.js";

function createMemoryStore() {
  let current = null;
  let tail = Promise.resolve();
  return {
    async acceptRevision(candidate) {
      let release;
      const previous = tail;
      tail = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        if (current === null) {
          current = candidate;
          return { outcome: "ACCEPTED" };
        }
        if (candidate.revision < current.revision) {
          return { outcome: "ROLLBACK_REJECTED" };
        }
        if (candidate.revision === current.revision) {
          return { outcome: candidate.payloadDigest === current.payloadDigest
            ? "IDEMPOTENT" : "EQUIVOCATION_REJECTED" };
        }
        current = candidate;
        return { outcome: "ACCEPTED" };
      } finally {
        release();
      }
    },
    inspect: () => current,
  };
}

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);

test("accepts first revision and advances only to a higher revision", async () => {
  const store = createMemoryStore();
  assert.equal((await acceptMonotonicRevision(store, 1, digestA)).outcome, "ACCEPTED");
  assert.equal((await acceptMonotonicRevision(store, 2, digestB)).outcome, "ACCEPTED");
  assert.equal(store.inspect().revision, 2);
});

test("rejects lower revision without changing the floor", async () => {
  const store = createMemoryStore();
  await acceptMonotonicRevision(store, 4, digestA);
  assert.equal((await acceptMonotonicRevision(store, 3, digestB)).outcome, "ROLLBACK_REJECTED");
  assert.equal(store.inspect().revision, 4);
});

test("same revision and digest is idempotent", async () => {
  const store = createMemoryStore();
  await acceptMonotonicRevision(store, 4, digestA);
  assert.equal((await acceptMonotonicRevision(store, 4, digestA)).outcome, "IDEMPOTENT");
});

test("same revision with different digest is equivocation", async () => {
  const store = createMemoryStore();
  await acceptMonotonicRevision(store, 4, digestA);
  assert.equal((await acceptMonotonicRevision(store, 4, digestB)).outcome, "EQUIVOCATION_REJECTED");
  assert.equal(store.inspect().payloadDigest, digestA);
});

test("concurrent candidates linearize to one floor without regression", async () => {
  const store = createMemoryStore();
  const outcomes = await Promise.all([
    acceptMonotonicRevision(store, 7, digestA),
    acceptMonotonicRevision(store, 5, digestB),
    acceptMonotonicRevision(store, 6, "c".repeat(64)),
  ]);
  assert.equal(store.inspect().revision, 7);
  assert.ok(outcomes.every(item => [
    "ACCEPTED", "ROLLBACK_REJECTED", "IDEMPOTENT", "EQUIVOCATION_REJECTED",
  ].includes(item.outcome)));
});

test("storage errors propagate and fail closed", async () => {
  const failure = new Error("storage unavailable");
  const store = { acceptRevision: async () => { throw failure; } };
  await assert.rejects(acceptMonotonicRevision(store, 1, digestA), error => error === failure);
});

test("rejects malformed inputs and invalid backend outcomes", async () => {
  const store = createMemoryStore();
  await assert.rejects(acceptMonotonicRevision(store, 0, digestA), /positive safe integer/);
  await assert.rejects(acceptMonotonicRevision(store, 1, "A".repeat(64)), /lowercase SHA-256/);
  await assert.rejects(acceptMonotonicRevision({ acceptRevision: async () => ({ outcome: "OK" }) }, 1, digestA), /invalid outcome/);
});
