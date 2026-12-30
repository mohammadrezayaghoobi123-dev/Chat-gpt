import assert from "node:assert/strict";
import test from "node:test";

import { WITNESS_OUTCOME } from "../src/replay-witness-contract.js";
import { createMemoryWitness } from "./fakes/memory-witness.js";

const SHARD = {
  namespace: "master-brain-security-engine",
  shard_map_version: "replay-registry-v1",
  shard_id: "replay-registry-v1-shard-07"
};
const IDENTITY = {
  issuer: "https://token.actions.githubusercontent.com",
  workflow_identity: "https://github.com/example/repo/.github/workflows/test.yml@refs/heads/main",
  repository_id: 123456,
  run_id: 987654,
  run_attempt: 1
};
const GENESIS_HEAD = { sequence: 0, event_hash: "0".repeat(64) };

function request(overrides = {}) {
  return {
    ...SHARD,
    epoch: 1,
    operation_id: "op_0123456789abcdef",
    request_hash: "a".repeat(64),
    identity: { ...IDENTITY },
    record_sha256: "b".repeat(64),
    expected_head: { ...GENESIS_HEAD },
    ...overrides
  };
}

test("first accepted identity creates one CONSUMED event at the shard genesis", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });

  const result = await witness.append(request());

  assert.equal(result.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.equal(result.event.sequence, 1);
  assert.equal(result.event.previous_event_hash, "0".repeat(64));
  assert.equal(result.event.identity.repository_id, 123456);
  assert.equal(result.event.record_sha256, "b".repeat(64));
  assert.match(result.event_hash, /^[0-9a-f]{64}$/);
  assert.equal(result.signature.byteLength, 64);

  assert.deepEqual(await witness.getHead(SHARD), {
    epoch: 1,
    sequence: 1,
    event_hash: result.event_hash
  });
});

test("unavailable Witness fails closed without creating a shard event or identity binding", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a),
    faults: { witnessUnavailable: true }
  });

  const result = await witness.append(request());

  assert.equal(result.outcome, WITNESS_OUTCOME.UNAVAILABLE);
  assert.deepEqual(await witness.getHead(SHARD), {
    epoch: 0,
    sequence: 0,
    event_hash: "0".repeat(64)
  });
  assert.deepEqual(await witness.lookup({
    ...SHARD,
    operation_id: "op_0123456789abcdef",
    identity: IDENTITY
  }), {
    operation_status: "ABSENT",
    identity_status: "ABSENT",
    receipt: null,
    identity_binding: null
  });
  assert.deepEqual(await witness.readEvents({ ...SHARD }), []);
});

test("a lost response after Witness commit is resolved by operation ID and full identity", async () => {
  const faults = { dropWitnessResponseAfterCommit: true };
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a),
    faults
  });

  await assert.rejects(
    witness.append(request()),
    error => error.code === "WITNESS_RESPONSE_LOST"
  );

  const lookup = await witness.lookup({
    ...SHARD,
    operation_id: "op_0123456789abcdef",
    identity: IDENTITY
  });
  assert.equal(lookup.operation_status, "FOUND");
  assert.equal(lookup.identity_status, "BOUND");
  assert.equal(lookup.receipt.event.sequence, 1);

  const retry = await witness.append(request());
  assert.equal(retry.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.equal(retry.event.sequence, 1);
  assert.equal((await witness.getHead(SHARD)).sequence, 1);
  assert.equal((await witness.readEvents({ ...SHARD })).length, 1);
});

