import test from "node:test";
import assert from "node:assert/strict";
import { createDurableObjectWitnessTransactionJournal } from "../security-gate-witness-transaction-journal.js";
import { commitMonotonicRevisionWithWitness } from "../security-gate-witness-transaction.js";

const scope = Object.freeze({ registryId: "registry-a", trustDomain: "security-gate" });
const candidate = Object.freeze({
  protocol: "MBREG1",
  registryId: "registry-a",
  trustDomain: "security-gate",
  revision: 7,
  payloadDigest: "a".repeat(64),
  requestId: "req-0007",
  predecessorCheckpointDigest: "b".repeat(64),
  predecessorWitnessSequence: 6,
  rootKeyId: "root-2026",
  policyId: "policy-v1",
});
const checkpoint = { sequence: 7, digest: "c".repeat(64) };


class FakeSQLiteDurableObjectStorage {
  constructor() {
    this.data = new Map();
    this.kv = {
      get: key => {
        const value = this.data.get(key);
        return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      },
      put: (key, value) => {
        this.data.set(key, JSON.parse(JSON.stringify(value)));
      },
    };
    // The top-level API is asynchronous; transactionSync must not use it.
    this.get = async key => this.kv.get(key);
    this.put = async (key, value) => this.kv.put(key, value);
  }
  transactionSync(callback) {
    const original = this.data;
    this.data = new Map(original);
    try {
      return callback();
    } catch (error) {
      this.data = original;
      throw error;
    }
  }
}

class FakeDurableObjectStorage {
  constructor() { this.data = new Map(); }
  async transaction(callback) {
    const staged = new Map(this.data);
    const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const transaction = {
      async get(key) { return clone(staged.get(key)); },
      async put(key, value) { staged.set(key, clone(value)); },
    };
    const result = await callback(transaction);
    this.data = staged;
    return result;
  }
}

test("persists exact transaction state through durable storage transactions", async () => {
  const storage = new FakeDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  assert.equal((await journal.begin(candidate)).state, "NEW");
  assert.equal((await journal.markPrimaryCommitted(candidate)).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
  assert.equal((await journal.markWitnessPending(candidate)).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
  const finalized = await journal.markBothCommitted(candidate, checkpoint);
  assert.equal(finalized.state, "BOTH_COMMITTED");
  assert.deepEqual(finalized.checkpoint, checkpoint);
  const reopened = createDurableObjectWitnessTransactionJournal(storage, scope);
  assert.deepEqual(await reopened.begin(candidate), finalized);
});

test("rejects requestId reuse with different candidate bytes", async () => {
  const journal = createDurableObjectWitnessTransactionJournal(new FakeDurableObjectStorage(), scope);
  await journal.begin(candidate);
  await assert.rejects(
    journal.begin({ ...candidate, payloadDigest: "d".repeat(64) }),
    /different candidate/,
  );
});

test("rejects cross-scope candidates before storage mutation", async () => {
  const storage = new FakeDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  await assert.rejects(
    journal.begin({ ...candidate, registryId: "registry-other" }),
    /trusted journal scope/,
  );
  assert.equal(storage.data.size, 0);
});

test("does not downgrade a finalized transaction or replace its checkpoint", async () => {
  const journal = createDurableObjectWitnessTransactionJournal(new FakeDurableObjectStorage(), scope);
  await journal.begin(candidate);
  await journal.markPrimaryCommitted(candidate);
  await journal.markBothCommitted(candidate, checkpoint);
  assert.equal((await journal.markWitnessPending(candidate)).state, "BOTH_COMMITTED");
  await assert.rejects(
    journal.markBothCommitted(candidate, { sequence: 7, digest: "d".repeat(64) }),
    /different checkpoint/,
  );
});

test("requires transactional durable-object storage", () => {
  assert.throws(
    () => createDurableObjectWitnessTransactionJournal({}, scope),
    /storage.transaction/,
  );
});


test("Durable Object journal satisfies the primary-witness orchestrator contract", async () => {
  const storage = new FakeDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  let primaryCalls = 0;
  let witnessCalls = 0;
  const primaryStore = {
    async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; },
  };
  const witness = {
    async compareAndAdvance() {
      witnessCalls += 1;
      return { outcome: "ADVANCED", checkpoint };
    },
  };
  const dependencies = {
    candidate,
    trustedScope: scope,
    primaryStore,
    witness,
    journal,
    verifyCheckpoint: async value => value.sequence === checkpoint.sequence &&
      value.digest === checkpoint.digest,
  };
  const first = await commitMonotonicRevisionWithWitness(dependencies);
  assert.equal(first.state, "BOTH_COMMITTED");
  const replay = await commitMonotonicRevisionWithWitness({
    ...dependencies,
    journal: createDurableObjectWitnessTransactionJournal(storage, scope),
  });
  assert.equal(replay.state, "BOTH_COMMITTED");
  assert.equal(primaryCalls, 1);
  assert.equal(witnessCalls, 1);
});


test("witness failure leaves a durable pending state that retry finalizes without re-accepting primary", async () => {
  const storage = new FakeDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  let primaryCalls = 0;
  const primaryStore = {
    async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; },
  };
  const failingWitness = {
    async compareAndAdvance() { throw new Error("witness unavailable"); },
  };
  const healthyWitness = {
    async compareAndAdvance() { return { outcome: "ADVANCED", checkpoint }; },
  };
  const base = {
    candidate,
    trustedScope: scope,
    primaryStore,
    journal,
    verifyCheckpoint: async value =>
      value.sequence === checkpoint.sequence && value.digest === checkpoint.digest,
  };

  await assert.rejects(
    commitMonotonicRevisionWithWitness({ ...base, witness: failingWitness }),
    /witness unavailable/,
  );
  assert.equal((await journal.begin(candidate)).state, "PRIMARY_COMMITTED_WITNESS_PENDING");

  const reopenedJournal = createDurableObjectWitnessTransactionJournal(storage, scope);
  const recovered = await commitMonotonicRevisionWithWitness({
    ...base,
    witness: healthyWitness,
    journal: reopenedJournal,
  });
  assert.equal(recovered.state, "BOTH_COMMITTED");
  assert.equal(primaryCalls, 1);
});

test("checkpoint verification failure persists witness-pending state", async () => {
  const journal = createDurableObjectWitnessTransactionJournal(new FakeDurableObjectStorage(), scope);
  const primaryStore = { async acceptRevision() { return { outcome: "ACCEPTED" }; } };
  const witness = { async compareAndAdvance() { return { outcome: "ADVANCED", checkpoint }; } };
  await assert.rejects(
    commitMonotonicRevisionWithWitness({
      candidate, trustedScope: scope, primaryStore, witness, journal,
      verifyCheckpoint: async () => false,
    }),
    /checkpoint verification failed/,
  );
  assert.equal((await journal.begin(candidate)).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
});

test("rejects witness-pending transition before primary commit", async () => {
  const journal = createDurableObjectWitnessTransactionJournal(new FakeDurableObjectStorage(), scope);
  await journal.begin(candidate);
  await assert.rejects(journal.markWitnessPending(candidate), /recorded primary commit/);
});


test("uses transactionSync and synchronous KV methods for SQLite-backed Durable Objects", async () => {
  const storage = new FakeSQLiteDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  assert.equal((await journal.begin(candidate)).state, "NEW");
  assert.equal((await journal.markPrimaryCommitted(candidate)).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
  const finalized = await journal.markBothCommitted(candidate, checkpoint);
  assert.equal(finalized.state, "BOTH_COMMITTED");
  assert.deepEqual((await createDurableObjectWitnessTransactionJournal(storage, scope).begin(candidate)), finalized);
});


test("SQLite Durable Object journal resumes after witness failure without re-advancing primary", async () => {
  const storage = new FakeSQLiteDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  let primaryCalls = 0;
  const primaryStore = {
    async acceptRevision() { primaryCalls += 1; return { outcome: "ACCEPTED" }; },
  };
  const failingWitness = {
    async compareAndAdvance() { throw new Error("witness offline"); },
  };
  const healthyWitness = {
    async compareAndAdvance() { return { outcome: "ADVANCED", checkpoint }; },
  };
  const base = {
    candidate,
    trustedScope: scope,
    primaryStore,
    journal,
    verifyCheckpoint: async value =>
      value.sequence === checkpoint.sequence && value.digest === checkpoint.digest,
  };
  await assert.rejects(
    commitMonotonicRevisionWithWitness({ ...base, witness: failingWitness }),
    /witness offline/,
  );
  assert.equal((await journal.begin(candidate)).state, "PRIMARY_COMMITTED_WITNESS_PENDING");
  const recovered = await commitMonotonicRevisionWithWitness({
    ...base,
    witness: healthyWitness,
    journal: createDurableObjectWitnessTransactionJournal(storage, scope),
  });
  assert.equal(recovered.state, "BOTH_COMMITTED");
  assert.equal(primaryCalls, 1);
});


test("serializes the transaction candidate with the same canonical key order as the Python journal", async () => {
  const storage = new FakeSQLiteDurableObjectStorage();
  const journal = createDurableObjectWitnessTransactionJournal(storage, scope);
  await journal.begin(candidate);
  const record = [...storage.data.values()][0];
  assert.equal(record.candidateJson,
    '{"payloadDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","policyId":"policy-v1","predecessorCheckpointDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","predecessorWitnessSequence":6,"protocol":"MBREG1","registryId":"registry-a","requestId":"req-0007","revision":7,"rootKeyId":"root-2026","trustDomain":"security-gate"}');
});
