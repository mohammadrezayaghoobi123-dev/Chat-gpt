import assert from "node:assert/strict";
import test from "node:test";

import { computeReplayEventHash } from "../src/replay-receipt.js";
import { ANCHOR_OUTCOME } from "../src/replay-witness-contract.js";
import { createMemoryWitness } from "./fakes/memory-witness.js";
import { createMemoryAnchor } from "./fakes/memory-anchor.js";

const SHARD = {
  namespace: "master-brain-security-engine",
  shard_map_version: "replay-registry-v1",
  shard_id: "replay-registry-v1-shard-07"
};
const GENESIS = { epoch: 0, sequence: 0, event_hash: "0".repeat(64) };
const SIGNATURE = new Uint8Array(64).fill(0x5a);

async function makeEnvelope({ operation_id = "op_0123456789abcdef", record_sha256 = "b".repeat(64) } = {}) {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(SIGNATURE)
  });
  const result = await witness.append({
    ...SHARD,
    epoch: 1,
    operation_id,
    request_hash: "a".repeat(64),
    identity: {
      issuer: "https://token.actions.githubusercontent.com",
      workflow_identity: "https://github.com/example/repo/.github/workflows/test.yml@refs/heads/main",
      repository_id: 123456,
      run_id: 987654,
      run_attempt: 1
    },
    record_sha256,
    expected_head: GENESIS
  });
  return {
    ...SHARD,
    epoch: result.event.epoch,
    event: result.event,
    event_hash: result.event_hash,
    signature: result.signature
  };
}

function createAnchor(overrides = {}) {
  return createMemoryAnchor({
    verifyEvent: async (_event, _eventHash, signature) =>
      signature instanceof Uint8Array && signature.byteLength === 64 && signature[0] === 0x5a,
    ...overrides
  });
}

test("Anchor appends a verified contiguous event and returns a stable attestation reference", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor();

  const result = await anchor.append({ ...envelope, expected_head: GENESIS });

  assert.equal(result.outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal(result.event_hash, envelope.event_hash);
  assert.equal(result.attestation_ref, `memory-anchor:1:${envelope.event_hash}`);
  assert.deepEqual(await anchor.getHead(SHARD), {
    epoch: 1,
    sequence: 1,
    event_hash: envelope.event_hash
  });
});

test("Anchor rejects an invalid signature without changing its head or archive", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor();
  const result = await anchor.append({
    ...envelope,
    signature: new Uint8Array(64).fill(0),
    expected_head: GENESIS
  });

  assert.equal(result.outcome, ANCHOR_OUTCOME.INVALID_SIGNATURE);
  assert.deepEqual(await anchor.getHead(SHARD), GENESIS);
  assert.deepEqual(await anchor.readEvents(SHARD), []);
});

test("Anchor rejects a stale expected head without mutating its archive", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor();
  const result = await anchor.append({
    ...envelope,
    expected_head: { epoch: 0, sequence: 8, event_hash: "c".repeat(64) }
  });

  assert.equal(result.outcome, ANCHOR_OUTCOME.CAS_MISMATCH);
  assert.deepEqual(await anchor.getHead(SHARD), GENESIS);
  assert.deepEqual(await anchor.readEvents(SHARD), []);
});

test("Anchor rejects a sequence gap before accepting later events", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(SIGNATURE)
  });
  const identity = {
    issuer: "https://token.actions.githubusercontent.com",
    workflow_identity: "https://github.com/example/repo/.github/workflows/test.yml@refs/heads/main",
    repository_id: 123456,
    run_id: 987654,
    run_attempt: 1
  };
  const first = await witness.append({
    ...SHARD, epoch: 1, operation_id: "op_0123456789abcdef",
    request_hash: "a".repeat(64), identity, record_sha256: "b".repeat(64), expected_head: GENESIS
  });
  const second = await witness.append({
    ...SHARD, epoch: 1, operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64), identity: { ...identity, run_id: identity.run_id + 1 },
    record_sha256: "e".repeat(64),
    expected_head: { epoch: 1, sequence: 1, event_hash: first.event_hash }
  });
  const anchor = createAnchor();
  const result = await anchor.append({
    ...SHARD, epoch: 1, event: second.event, event_hash: second.event_hash,
    signature: second.signature, expected_head: GENESIS
  });

  assert.equal(result.outcome, ANCHOR_OUTCOME.GAP);
  assert.deepEqual(await anchor.getHead(SHARD), GENESIS);
});

test("Anchor treats an exact duplicate as idempotent and rejects a same-sequence fork", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor();
  const first = await anchor.append({ ...envelope, expected_head: GENESIS });
  const duplicate = await anchor.append({ ...envelope, expected_head: GENESIS });

  assert.equal(first.outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal(duplicate.outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal(duplicate.attestation_ref, first.attestation_ref);

  const forkEvent = { ...envelope.event, record_sha256: "e".repeat(64) };
  const forkHash = await computeReplayEventHash(forkEvent);
  const fork = await anchor.append({
    ...envelope,
    event: forkEvent,
    event_hash: forkHash,
    expected_head: GENESIS
  });
  assert.equal(fork.outcome, ANCHOR_OUTCOME.FORK);
  assert.equal((await anchor.readEvents(SHARD)).length, 1);
});

test("Anchor response loss is resolved by lookup and retry without duplicate archive entries", async () => {
  const faults = { dropAnchorResponseAfterCommit: true };
  const envelope = await makeEnvelope();
  const anchor = createAnchor({ faults });

  await assert.rejects(
    anchor.append({ ...envelope, expected_head: GENESIS }),
    error => error.code === "ANCHOR_RESPONSE_LOST"
  );
  const lookup = await anchor.lookup({
    ...SHARD,
    sequence: 1,
    event_hash: envelope.event_hash
  });
  assert.equal(lookup.status, "FOUND");
  assert.equal(lookup.attestation_ref, `memory-anchor:1:${envelope.event_hash}`);

  const retry = await anchor.append({ ...envelope, expected_head: GENESIS });
  assert.equal(retry.outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal((await anchor.readEvents(SHARD)).length, 1);
});

test("unavailable Anchor fails closed without mutating its head or archive", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor({ faults: { anchorUnavailable: true } });
  const result = await anchor.append({ ...envelope, expected_head: GENESIS });

  assert.equal(result.outcome, ANCHOR_OUTCOME.UNAVAILABLE);
  assert.deepEqual(await anchor.getHead(SHARD), GENESIS);
  assert.deepEqual(await anchor.readEvents(SHARD), []);
});


test("Anchor retains the complete ordered event archive for recovery reads", async () => {
  const witness = createMemoryWitness({
    signer_id: "test-witness",
    key_id: "test-key-01",
    signEvent: async () => new Uint8Array(SIGNATURE)
  });
  const identity = {
    issuer: "https://token.actions.githubusercontent.com",
    workflow_identity: "https://github.com/example/repo/.github/workflows/test.yml@refs/heads/main",
    repository_id: 123456,
    run_id: 987654,
    run_attempt: 1
  };
  const first = await witness.append({
    ...SHARD, epoch: 1, operation_id: "op_0123456789abcdef",
    request_hash: "a".repeat(64), identity, record_sha256: "b".repeat(64), expected_head: GENESIS
  });
  const second = await witness.append({
    ...SHARD, epoch: 1, operation_id: "op_abcdef0123456789",
    request_hash: "d".repeat(64), identity: { ...identity, run_id: identity.run_id + 1 },
    record_sha256: "e".repeat(64),
    expected_head: { epoch: 1, sequence: 1, event_hash: first.event_hash }
  });
  const anchor = createAnchor();
  await anchor.append({
    ...SHARD, epoch: 1, event: first.event, event_hash: first.event_hash,
    signature: first.signature, expected_head: GENESIS
  });
  await anchor.append({
    ...SHARD, epoch: 1, event: second.event, event_hash: second.event_hash,
    signature: second.signature,
    expected_head: { epoch: 1, sequence: 1, event_hash: first.event_hash }
  });

  const archive = await anchor.readEvents({ ...SHARD, from_sequence: 1, limit: 10 });
  assert.deepEqual(archive.map(record => record.event.sequence), [1, 2]);
  assert.equal(archive[0].event_hash, first.event_hash);
  assert.equal(archive[1].event.previous_event_hash, first.event_hash);
  assert.equal(archive[1].event_hash, second.event_hash);
  assert.deepEqual(await anchor.getHead(SHARD), {
    epoch: 1,
    sequence: 2,
    event_hash: second.event_hash
  });
});

test("missing Anchor expected head fails closed without mutation", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor();
  const result = await anchor.append({ ...envelope, expected_head: undefined });
  assert.equal(result.outcome, ANCHOR_OUTCOME.CAS_MISMATCH);
  assert.deepEqual(await anchor.getHead(SHARD), GENESIS);
  assert.deepEqual(await anchor.readEvents(SHARD), []);
});

async function makeEpochTwoEnvelope() {
  const base = await makeEnvelope();
  const event = { ...base.event, shard_id: "replay-registry-v1-shard-08", epoch: 2 };
  const event_hash = await computeReplayEventHash(event);
  return { ...base, shard_id: event.shard_id, epoch: 2, event, event_hash, signature: new Uint8Array(SIGNATURE) };
}

test("Anchor rejects old epoch after transition and accepts epoch 2 on a new shard with fixed map version", async () => {
  const anchor = createAnchor();
  const first = await makeEnvelope();
  assert.equal((await anchor.append({ ...first, expected_head: GENESIS })).outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal(anchor.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 0, next_epoch: 1 }), false);
  assert.equal(anchor.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 3 }), false);
  assert.deepEqual(await anchor.getHead(SHARD), { epoch: 1, sequence: 1, event_hash: first.event_hash });
  assert.equal(anchor.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  const stale = await makeEnvelope({ operation_id: "op_abcdef0123456789" });
  assert.equal((await anchor.append({ ...stale, expected_head: GENESIS })).outcome, ANCHOR_OUTCOME.CAS_MISMATCH);
  const next = await makeEpochTwoEnvelope();
  const accepted = await anchor.append({ ...next, expected_head: GENESIS });
  assert.equal(accepted.outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal(accepted.event.shard_map_version, "replay-registry-v1");
});

test("Anchor signing verification released after an epoch transition cannot mutate archive or head", async () => {
  let releaseVerify;
  let started;
  const verifying = new Promise(resolve => { releaseVerify = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  let verifyCalls = 0;
  const anchor = createAnchor({ verifyEvent: async () => {
    verifyCalls += 1;
    if (verifyCalls === 2) { started(); await verifying; }
    return true;
  } });
  const envelope = await makeEnvelope();
  const seedEnvelope = await makeEnvelope();
  const seedResult = await anchor.append({ ...seedEnvelope, expected_head: GENESIS });
  assert.equal(seedResult.outcome, ANCHOR_OUTCOME.ANCHORED);
  const held = await makeEnvelope({ operation_id: "op_abcdef0123456789" });
  const heldEvent = { ...held.event, shard_id: "replay-registry-v1-shard-08" };
  const heldHash = await computeReplayEventHash(heldEvent);
  const pending = anchor.append({ ...held, shard_id: heldEvent.shard_id, event: heldEvent, event_hash: heldHash, expected_head: GENESIS });
  await entered;
  assert.equal(anchor.transitionShardMapEpoch({ namespace: SHARD.namespace, expected_epoch: 1, next_epoch: 2 }), true);
  releaseVerify();
  assert.equal((await pending).outcome, ANCHOR_OUTCOME.CAS_MISMATCH);
  const heldShard = { ...SHARD, shard_id: "replay-registry-v1-shard-08" };
  assert.deepEqual(await anchor.getHead(heldShard), GENESIS);
  assert.deepEqual(await anchor.readEvents(heldShard), []);
});

test("Anchor returns the exact anchored record for an idempotent retry after epoch transition", async () => {
  const envelope = await makeEnvelope();
  const anchor = createAnchor();
  const first = await anchor.append({ ...envelope, expected_head: GENESIS });
  assert.equal(first.outcome, ANCHOR_OUTCOME.ANCHORED);

  assert.equal(anchor.transitionShardMapEpoch({
    namespace: SHARD.namespace,
    expected_epoch: 1,
    next_epoch: 2
  }), true);

  const retry = await anchor.append({ ...envelope, expected_head: GENESIS });
  assert.equal(retry.outcome, ANCHOR_OUTCOME.ANCHORED);
  assert.equal(retry.event_hash, first.event_hash);
  assert.equal(retry.attestation_ref, first.attestation_ref);
  assert.deepEqual(await anchor.readEvents(SHARD), [first]);
  assert.deepEqual(await anchor.getHead(SHARD), first.head);
});
