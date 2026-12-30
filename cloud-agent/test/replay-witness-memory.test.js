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
const GENESIS_HEAD = { epoch: 0, sequence: 0, event_hash: "0".repeat(64) };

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



test("stale expected head is rejected without creating shard state or indexes", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });

  const result = await witness.append(request({
    expected_head: { sequence: 9, event_hash: "c".repeat(64) }
  }));

  assert.equal(result.outcome, WITNESS_OUTCOME.CAS_MISMATCH);
  assert.deepEqual(await witness.getHead(SHARD), {
    epoch: 0,
    sequence: 0,
    event_hash: "0".repeat(64)
  });
  assert.deepEqual(await witness.readEvents({ ...SHARD }), []);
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
});

test("same identity and digest under a new operation is REPLAY and preserves the first binding", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });

  const first = await witness.append(request());
  const second = await witness.append(request({
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64),
    expected_head: {
      epoch: first.event.epoch,
      sequence: first.event.sequence,
      event_hash: first.event_hash
    }
  }));

  assert.equal(first.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.equal(second.outcome, WITNESS_OUTCOME.REPLAY);
  assert.equal(second.event.sequence, 2);
  assert.equal(second.event.record_sha256, "b".repeat(64));
  const lookup = await witness.lookup({
    ...SHARD,
    operation_id: "op_abcdef0123456789",
    identity: IDENTITY
  });
  assert.equal(lookup.identity_binding.first_operation_id, "op_0123456789abcdef");
  assert.equal(lookup.identity_binding.record_sha256, "b".repeat(64));
});

test("same identity with a changed digest is IDENTITY_CONFLICT and cannot replace first digest", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });

  const first = await witness.append(request());
  const conflict = await witness.append(request({
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64),
    record_sha256: "e".repeat(64),
    expected_head: {
      epoch: first.event.epoch,
      sequence: first.event.sequence,
      event_hash: first.event_hash
    }
  }));

  assert.equal(conflict.outcome, WITNESS_OUTCOME.IDENTITY_CONFLICT);
  assert.equal(conflict.event.sequence, 2);
  const lookup = await witness.lookup({
    ...SHARD,
    operation_id: "op_abcdef0123456789",
    identity: IDENTITY
  });
  assert.equal(lookup.identity_binding.first_operation_id, "op_0123456789abcdef");
  assert.equal(lookup.identity_binding.record_sha256, "b".repeat(64));
});

test("operation ID reuse with a changed request hash does not mutate the original receipt", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });

  const first = await witness.append(request());
  const conflict = await witness.append(request({
    request_hash: "f".repeat(64),
    record_sha256: "e".repeat(64)
  }));

  assert.equal(conflict.outcome, WITNESS_OUTCOME.OPERATION_CONFLICT);
  assert.equal((await witness.getHead(SHARD)).sequence, 1);
  const lookup = await witness.lookup({
    ...SHARD,
    operation_id: "op_0123456789abcdef",
    identity: IDENTITY
  });
  assert.equal(lookup.receipt.event_hash, first.event_hash);
  assert.equal(lookup.receipt.event.record_sha256, "b".repeat(64));
});

test("concurrent same-head appends allocate one sequence and fail the losing CAS", async () => {
  let releaseSigner;
  const signerGate = new Promise(resolve => { releaseSigner = resolve; });
  let signerCalls = 0;
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => {
      signerCalls += 1;
      if (signerCalls === 2) releaseSigner();
      await signerGate;
      return new Uint8Array(64).fill(signerCalls);
    }
  });

  const [left, right] = await Promise.all([
    witness.append(request()),
    witness.append(request({
      operation_id: "op_abcdef0123456789",
      request_hash: "d".repeat(64),
      identity: { ...IDENTITY, run_id: IDENTITY.run_id + 1 }
    }))
  ]);

  const outcomes = [left.outcome, right.outcome].sort();
  assert.deepEqual(outcomes, [WITNESS_OUTCOME.CAS_MISMATCH, WITNESS_OUTCOME.CONSUMED].sort());
  assert.equal((await witness.getHead(SHARD)).sequence, 1);
  assert.equal((await witness.readEvents({ ...SHARD })).length, 1);
});

test("signEvent callback cannot mutate the canonical event after its hash is computed", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async event => {
      event.record_sha256 = "c".repeat(64);
      return new Uint8Array(64).fill(0x5a);
    }
  });

  await assert.rejects(witness.append(request()), TypeError);
  assert.deepEqual(await witness.getHead(SHARD), {
    epoch: 0,
    sequence: 0,
    event_hash: "0".repeat(64)
  });
  assert.deepEqual(await witness.readEvents({ ...SHARD }), []);
});



test("concurrent same-identity operations serialize to one CONSUMED binding", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const leftRequest = request();
  const rightRequest = request({
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64)
  });

  const [left, right] = await Promise.all([
    witness.append(leftRequest),
    witness.append(rightRequest)
  ]);
  const results = [
    { request: leftRequest, result: left },
    { request: rightRequest, result: right }
  ];
  assert.equal(results.filter(item => item.result.outcome === WITNESS_OUTCOME.CONSUMED).length, 1);
  assert.equal(results.filter(item => item.result.outcome === WITNESS_OUTCOME.CAS_MISMATCH).length, 1);
  assert.equal((await witness.getHead(SHARD)).sequence, 1);

  const loser = results.find(item => item.result.outcome === WITNESS_OUTCOME.CAS_MISMATCH);
  const head = await witness.getHead(SHARD);
  const retry = await witness.append({
    ...loser.request,
    expected_head: { epoch: head.epoch, sequence: head.sequence, event_hash: head.event_hash }
  });
  assert.equal(retry.outcome, WITNESS_OUTCOME.REPLAY);
  assert.equal(retry.event.sequence, 2);
  assert.equal((await witness.getHead(SHARD)).sequence, 2);

  const lookup = await witness.lookup({
    ...SHARD,
    operation_id: loser.request.operation_id,
    identity: IDENTITY
  });
  assert.equal(lookup.identity_binding.record_sha256, "b".repeat(64));
  assert.notEqual(lookup.identity_binding.first_operation_id, loser.request.operation_id);
});


test("expected-head epoch is part of the Witness compare-and-swap tuple", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const first = await witness.append(request());
  const result = await witness.append(request({
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64),
    expected_head: {
      epoch: 0,
      sequence: first.event.sequence,
      event_hash: first.event_hash
    }
  }));

  assert.equal(result.outcome, WITNESS_OUTCOME.CAS_MISMATCH);
  assert.equal((await witness.getHead(SHARD)).epoch, 1);
  assert.equal((await witness.getHead(SHARD)).sequence, 1);
});


test("Witness retains the complete ordered event range for recovery reads", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const first = await witness.append(request());
  const second = await witness.append(request({
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64),
    identity: { ...IDENTITY, run_id: IDENTITY.run_id + 1 },
    expected_head: {
      epoch: first.event.epoch,
      sequence: first.event.sequence,
      event_hash: first.event_hash
    }
  }));

  const archive = await witness.readEvents({ ...SHARD, from_sequence: 1, limit: 10 });
  assert.deepEqual(archive.map(receipt => receipt.event.sequence), [1, 2]);
  assert.equal(archive[0].event_hash, first.event_hash);
  assert.equal(archive[1].event.previous_event_hash, first.event_hash);
  assert.equal(archive[1].event_hash, second.event_hash);
});

test("missing Witness expected head fails closed without mutation", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const result = await witness.append(request({ expected_head: undefined }));
  assert.equal(result.outcome, WITNESS_OUTCOME.CAS_MISMATCH);
  assert.deepEqual(await witness.getHead(SHARD), {
    epoch: 0, sequence: 0, event_hash: "0".repeat(64)
  });
});


const NEXT_EPOCH_SHARD = {
  ...SHARD,
  shard_id: "replay-registry-v1-shard-08"
};

test("operation idempotency is namespace-wide across shard-map epochs", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const first = await witness.append(request());
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const retry = await witness.append(request({
    ...NEXT_EPOCH_SHARD,
    epoch: 2,
    expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
  }));

  assert.equal(first.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.deepEqual(retry.event, first.event);
  assert.equal(retry.event.shard_map_version, SHARD.shard_map_version);
  assert.deepEqual(await witness.readEvents({ ...NEXT_EPOCH_SHARD }), []);
  assert.equal(retry.idempotent_replay, true);
  const changedRequest = await witness.append(request({
    ...NEXT_EPOCH_SHARD,
    epoch: 2,
    request_hash: "c".repeat(64),
    expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
  }));
  assert.equal(changedRequest.outcome, WITNESS_OUTCOME.OPERATION_CONFLICT);
  const lookup = await witness.lookup({
    ...NEXT_EPOCH_SHARD,
    operation_id: "op_0123456789abcdef",
    identity: IDENTITY
  });
  assert.equal(lookup.operation_status, "FOUND");
  assert.equal(lookup.identity_status, "BOUND");
  assert.deepEqual(lookup.receipt.event, first.event);
});

test("consuming identity uniqueness spans shard-map epochs within a namespace", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const first = await witness.append(request());
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const replay = await witness.append(request({
    ...NEXT_EPOCH_SHARD,
    epoch: 2,
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64),
    expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
  }));
  const conflict = await witness.append(request({
    ...NEXT_EPOCH_SHARD,
    shard_id: "replay-registry-v1-shard-09",
    epoch: 2,
    operation_id: "op_fedcba9876543210",
    request_hash: "e".repeat(64),
    record_sha256: "f".repeat(64),
    expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
  }));

  assert.equal(first.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.equal(replay.outcome, WITNESS_OUTCOME.REPLAY);
  assert.equal(replay.event.outcome, WITNESS_OUTCOME.REPLAY);
  assert.equal(conflict.outcome, WITNESS_OUTCOME.IDENTITY_CONFLICT);
  assert.equal(conflict.event.outcome, WITNESS_OUTCOME.IDENTITY_CONFLICT);
  assert.equal((await witness.readEvents({ ...SHARD })).length, 1);
  assert.equal((await witness.readEvents({ ...NEXT_EPOCH_SHARD })).length, 1);
  assert.equal((await witness.readEvents({
    ...NEXT_EPOCH_SHARD,
    shard_id: "replay-registry-v1-shard-09"
  })).length, 1);
});

test("namespace isolation remains intact across identical operation and identity keys", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const first = await witness.append(request());
  const otherNamespace = await witness.append(request({
    namespace: "another-tenant",
    shard_id: SHARD.shard_id
  }));

  assert.equal(first.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.equal(otherNamespace.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.notDeepEqual(otherNamespace.event, first.event);
});

test("Witness exposes namespace-wide identity lookup across shard-map epochs", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(64).fill(0x5a)
  });
  const first = await witness.append(request());
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const replay = await witness.append(request({
    ...NEXT_EPOCH_SHARD,
    epoch: 2,
    operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64),
    expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
  }));

  assert.equal(replay.outcome, WITNESS_OUTCOME.REPLAY);
  const binding = await witness.lookupIdentity({ namespace: SHARD.namespace, identity: IDENTITY });
  const otherNamespace = await witness.lookupIdentity({ namespace: "another-tenant", identity: IDENTITY });
  assert.equal(binding.status, "BOUND");
  assert.equal(binding.record_sha256, "b".repeat(64));
  assert.equal(binding.first_operation_id, "op_0123456789abcdef");
  assert.deepEqual(binding.receipt.event, first.event);
  assert.equal(otherNamespace.status, "ABSENT");
});


test("concurrent same identity submissions remain unique after shard-map epoch transition", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => {
      await Promise.resolve();
      return new Uint8Array(64).fill(0x5a);
    }
  });
  const [first, second] = await Promise.all([
    witness.append(request()),
    witness.append(request({
      ...NEXT_EPOCH_SHARD,
      epoch: 1,
      operation_id: "op_abcdef0123456789",
      request_hash: "d".repeat(64),
      expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
    }))
  ]);

  assert.deepEqual([first.outcome, second.outcome], [
    WITNESS_OUTCOME.CONSUMED,
    WITNESS_OUTCOME.REPLAY
  ]);
  assert.equal((await witness.readEvents({ ...SHARD })).length, 1);
  assert.equal((await witness.readEvents({ ...NEXT_EPOCH_SHARD })).length, 1);

  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const afterTransition = await witness.append(request({
    ...NEXT_EPOCH_SHARD,
    shard_id: "replay-registry-v1-shard-09",
    epoch: 2,
    operation_id: "op_0123456789fedcba",
    request_hash: "f".repeat(64),
    expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) }
  }));
  assert.equal(afterTransition.outcome, WITNESS_OUTCOME.REPLAY);
  assert.equal((await witness.readEvents({ ...NEXT_EPOCH_SHARD, shard_id: "replay-registry-v1-shard-09" })).length, 1);

  const binding = await witness.lookupIdentity({ namespace: SHARD.namespace, identity: IDENTITY });
  assert.equal(binding.first_operation_id, "op_0123456789abcdef");
  assert.equal(binding.receipt.event.shard_map_version, SHARD.shard_map_version);
});

test("Witness fences old epochs and accepts epoch 2 on a new shard with the fixed map version", async () => {
  const witness = createMemoryWitness({ signer_id: "test-witness", key_id: "test-key-01", signEvent: async () => new Uint8Array(64).fill(0x5a) });
  const first = await witness.append(request());
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const stale = await witness.append(request({ operation_id: "op_abcdef0123456789", request_hash: "d".repeat(64), identity: { ...IDENTITY, run_id: IDENTITY.run_id + 1 }, expected_head: { epoch: 1, sequence: 1, event_hash: first.event_hash } }));
  assert.equal(stale.outcome, WITNESS_OUTCOME.CAS_MISMATCH);
  const accepted = await witness.append(request({ ...NEXT_EPOCH_SHARD, epoch: 2, operation_id: "op_fedcba9876543210", request_hash: "e".repeat(64), identity: { ...IDENTITY, run_id: IDENTITY.run_id + 2 }, expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) } }));
  assert.equal(accepted.outcome, WITNESS_OUTCOME.CONSUMED);
  assert.equal(accepted.event.shard_map_version, "replay-registry-v1");
});

test("Witness epoch transition is compare-and-swap and rejects stale or unsafe transitions", async () => {
  const witness = createMemoryWitness({ signer_id: "test-witness", key_id: "test-key-01", signEvent: async () => new Uint8Array(64).fill(0x5a) });
  await witness.append(request());
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 0, next_epoch: 1 }), false);
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 3 }), false);
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: Number.MAX_SAFE_INTEGER, next_epoch: Number.MAX_SAFE_INTEGER + 1 }), false);
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), false);
});

test("Witness signing released after an epoch transition cannot commit", async () => {
  let releaseSigner;
  let started;
  const signing = new Promise(resolve => { releaseSigner = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  let signCalls = 0;
  const witness = createMemoryWitness({ signer_id: "test-witness", key_id: "test-key-01", signEvent: async () => { signCalls += 1; if (signCalls === 2) { started(); await signing; } return new Uint8Array(64).fill(0x5a); } });
  const first = await witness.append(request());
  const pending = witness.append(request({ operation_id: "op_abcdef0123456789", request_hash: "d".repeat(64), identity: { ...IDENTITY, run_id: IDENTITY.run_id + 1 }, expected_head: { epoch: 1, sequence: 1, event_hash: first.event_hash } }));
  await entered;
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  releaseSigner();
  assert.equal((await pending).outcome, WITNESS_OUTCOME.CAS_MISMATCH);
  assert.deepEqual(await witness.getHead(SHARD), { epoch: 1, sequence: 1, event_hash: first.event_hash });
  assert.equal((await witness.readEvents({ ...SHARD })).length, 1);
  assert.equal((await witness.lookup({ ...SHARD, operation_id: "op_abcdef0123456789", identity: { ...IDENTITY, run_id: IDENTITY.run_id + 1 } })).operation_status, "ABSENT");
});

test("Witness returns the exact original receipt for an idempotent retry after transition", async () => {
  const witness = createMemoryWitness({ signer_id: "test-witness", key_id: "test-key-01", signEvent: async () => new Uint8Array(64).fill(0x5a) });
  const first = await witness.append(request());
  assert.equal(witness.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const retry = await witness.append(request({ ...NEXT_EPOCH_SHARD, epoch: 2, expected_head: { epoch: 0, sequence: 0, event_hash: "0".repeat(64) } }));
  assert.deepEqual({ ...retry, idempotent_replay: undefined }, { ...first, idempotent_replay: undefined });
});
