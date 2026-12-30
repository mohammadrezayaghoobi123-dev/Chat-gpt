import assert from "node:assert/strict";
import test from "node:test";

import {
  createInMemoryReplayAuthorities,
  createReplayAuthorityProtocol
} from "../src/replay-authority.js";

const ZERO_HASH = "0".repeat(64);
const BASE_EVENT = {
  schema_version: 1,
  namespace: "tenant-test",
  shard_map_version: "replay-registry-v1",
  shard_id: "replay-registry-v1-shard-01",
  epoch: 1,
  sequence: 1,
  previous_event_hash: ZERO_HASH,
  operation_id: "operation-id-0001",
  identity: {
    issuer: "https://issuer.example",
    workflow_identity: "https://github.com/acme/repo/.github/workflows/build.yml@refs/heads/main",
    repository_id: 123,
    run_id: 456,
    run_attempt: 1
  },
  record_sha256: "a".repeat(64),
  outcome: "CONSUMED",
  signer_id: "test-witness",
  key_id: "test-key-v1"
};

function createHarness(options = {}) {
  const authorities = createInMemoryReplayAuthorities({
    signEvent: async ({ event, event_hash }) => ({
      event,
      event_hash: options.wrongWitnessEventHash ? ZERO_HASH : event_hash,
      signature: options.invalidEventSignature ? "bad-signature" : "test-signature"
    }),
    ...options
  });
  const protocol = createReplayAuthorityProtocol({
    witness: authorities.witness,
    anchor: authorities.anchor,
    verifyEventEnvelope: async envelope => envelope.signature === "test-signature",
    verifyAnchorAttestation: async (attestation, envelope) =>
      attestation.valid === true &&
      attestation.event_hash === envelope.event_hash &&
      attestation.sequence === envelope.event.sequence &&
      attestation.shard_id === envelope.event.shard_id
  });
  return { ...authorities, protocol };
}

test("constructs only when both authority adapters expose the complete contract", () => {
  assert.throws(() => createReplayAuthorityProtocol({}), /witness/i);
  assert.throws(() => createReplayAuthorityProtocol({
    witness: { append: async () => ({}) },
    anchor: {}
  }), /method/i);
});

test("first identity decision is anchored before the protocol returns CONSUMED", async () => {
  const { protocol, anchor } = createHarness();
  const result = await protocol.append(BASE_EVENT);
  assert.equal(result.status, "COMMITTED");
  assert.equal(result.outcome, "CONSUMED");
  assert.equal(result.envelope.event.sequence, 1);
  assert.equal(result.anchor_attestation.event_hash, result.envelope.event_hash);
  assert.equal(anchor.inspect().length, 1);
});

test("same operation ID and request returns the original receipt without another sequence", async () => {
  const { protocol, witness, anchor } = createHarness();
  const first = await protocol.append(BASE_EVENT);
  const retry = await protocol.append(BASE_EVENT);
  assert.deepEqual(retry, first);
  assert.equal(witness.inspect().length, 1);
  assert.equal(anchor.inspect().length, 1);
});

test("same identity and digest under a new operation is REPLAY, not a second consume", async () => {
  const { protocol, witness } = createHarness();
  await protocol.append(BASE_EVENT);
  const replay = await protocol.append({
    ...BASE_EVENT,
    operation_id: "operation-id-0002",
    sequence: 1
  });
  assert.equal(replay.status, "COMMITTED");
  assert.equal(replay.outcome, "REPLAY");
  assert.equal(replay.envelope.event.sequence, 2);
  assert.equal(witness.inspect().length, 2);
});

test("same identity with a different digest is IDENTITY_CONFLICT", async () => {
  const { protocol } = createHarness();
  await protocol.append(BASE_EVENT);
  const conflict = await protocol.append({
    ...BASE_EVENT,
    operation_id: "operation-id-0003",
    record_sha256: "b".repeat(64)
  });
  assert.equal(conflict.status, "COMMITTED");
  assert.equal(conflict.outcome, "IDENTITY_CONFLICT");
  assert.equal(conflict.envelope.event.sequence, 2);
});

test("operation ID reuse with a different request hash fails closed", async () => {
  const { protocol, witness } = createHarness();
  await protocol.append(BASE_EVENT);
  await assert.rejects(
    protocol.append({ ...BASE_EVENT, record_sha256: "c".repeat(64) }),
    error => error.code === "OPERATION_ID_CONFLICT"
  );
  assert.equal(witness.inspect().length, 1);
});

test("stale expected head returns a typed compare-and-swap conflict", async () => {
  const { protocol, witness } = createHarness();
  await protocol.append(BASE_EVENT);
  const result = await protocol.append({
    ...BASE_EVENT,
    operation_id: "operation-id-0004"
  }, { expectedHead: { epoch: 1, sequence: 0, event_hash: ZERO_HASH } });
  assert.equal(result.status, "HEAD_CONFLICT");
  assert.equal(witness.inspect().length, 1);
});

test("Anchor outage never yields a successful composite receipt", async () => {
  const { protocol, anchor } = createHarness({ anchorAvailable: false });
  await assert.rejects(
    protocol.append(BASE_EVENT),
    error => error.code === "ANCHOR_UNAVAILABLE"
  );
  assert.equal(anchor.inspect().length, 0);
});

test("Anchor acknowledgment loss is recovered idempotently for the same event", async () => {
  const { protocol, anchor } = createHarness({ loseFirstAnchorAck: true });
  const first = await protocol.append(BASE_EVENT).catch(error => error);
  assert.equal(first.code, "ANCHOR_ACK_UNKNOWN");
  const recovered = await protocol.recover(BASE_EVENT.operation_id);
  assert.equal(recovered.status, "COMMITTED");
  assert.equal(recovered.outcome, "CONSUMED");
  assert.equal(anchor.inspect().length, 1);
});

test("Witness append response loss is resolved by operation lookup", async () => {
  const { protocol, witness } = createHarness({ loseFirstWitnessAck: true });
  const first = await protocol.append(BASE_EVENT).catch(error => error);
  assert.equal(first.code, "WITNESS_ACK_UNKNOWN");
  const recovered = await protocol.recover(BASE_EVENT.operation_id);
  assert.equal(recovered.status, "COMMITTED");
  assert.equal(recovered.outcome, "CONSUMED");
  assert.equal(witness.inspect().length, 1);
});

test("invalid event signature or Anchor attestation never returns COMMITTED", async () => {
  const invalidEvent = createHarness({ invalidEventSignature: true });
  await assert.rejects(
    invalidEvent.protocol.append(BASE_EVENT),
    error => error.code === "INVALID_EVENT_SIGNATURE"
  );
  const invalidAnchor = createHarness({ invalidAnchorAttestation: true });
  await assert.rejects(
    invalidAnchor.protocol.append(BASE_EVENT),
    error => error.code === "INVALID_ANCHOR_ATTESTATION"
  );
  const substitutedAnchor = createHarness({ wrongAnchorEventHash: true });
  await assert.rejects(
    substitutedAnchor.protocol.append(BASE_EVENT),
    error => error.code === "INVALID_ANCHOR_ATTESTATION"
  );
});

test("authority fakes are deterministic and have no network or storage dependencies", async () => {
  const first = createHarness();
  const second = createHarness();
  const a = await first.protocol.append(BASE_EVENT);
  const b = await second.protocol.append(BASE_EVENT);
  assert.deepEqual(a, b);
});

test("rejects a validly signed Witness event for a different logical operation", async () => {
  const { protocol: sourceProtocol, witness, anchor } = createHarness();
  const original = await sourceProtocol.append(BASE_EVENT);
  const substitutedWitness = {
    append: async () => ({ status: "COMMITTED", envelope: original.envelope }),
    getByOperationId: operationId => witness.getByOperationId(operationId),
    getHead: event => witness.getHead(event)
  };
  const guarded = createReplayAuthorityProtocol({
    witness: substitutedWitness,
    anchor,
    verifyEventEnvelope: async envelope => envelope.signature === "test-signature",
    verifyAnchorAttestation: async attestation => attestation.valid === true
  });
  await assert.rejects(
    guarded.append({ ...BASE_EVENT, operation_id: "operation-substituted" }),
    error => error.code === "WITNESS_REQUEST_MISMATCH"
  );
});

test("Witness unavailability fails closed without an Anchor write", async () => {
  const { protocol, anchor } = createHarness({ witnessAvailable: false });
  await assert.rejects(
    protocol.append(BASE_EVENT),
    error => error.code === "WITNESS_UNAVAILABLE"
  );
  assert.equal(anchor.inspect().length, 0);
});

test("per-shard compare-and-swap serializes concurrent appends and preserves contiguous sequence", async () => {
  const { witness } = createHarness();
  const head = await witness.getHead(BASE_EVENT);
  const firstEvent = { ...BASE_EVENT, operation_id: "operation-race-0001" };
  const secondEvent = { ...BASE_EVENT, operation_id: "operation-race-0002" };
  const [first, second] = await Promise.all([
    witness.append({ event: firstEvent, request_hash: "1".repeat(64), expected_head: head }),
    witness.append({ event: secondEvent, request_hash: "2".repeat(64), expected_head: head })
  ]);
  const winner = first.status === "COMMITTED" ? first : second;
  const loserEvent = first.status === "HEAD_CONFLICT" ? firstEvent : secondEvent;
  const loserHash = first.status === "HEAD_CONFLICT" ? "1".repeat(64) : "2".repeat(64);
  assert.equal(winner.status, "COMMITTED");
  const refreshed = await witness.getHead(BASE_EVENT);
  const retried = await witness.append({
    event: loserEvent,
    request_hash: loserHash,
    expected_head: refreshed
  });
  assert.equal(retried.status, "COMMITTED");
  const sequences = witness.inspect().map(item => item.event.sequence).sort((a, b) => a - b);
  assert.deepEqual(sequences, [1, 2]);
  assert.deepEqual(witness.inspect().map(item => item.event.outcome).sort(), ["CONSUMED", "REPLAY"]);
});

test("rejects a signed Witness envelope whose event hash is not canonical", async () => {
  const { protocol, anchor } = createHarness({ wrongWitnessEventHash: true });
  await assert.rejects(
    protocol.append(BASE_EVENT),
    error => error.code === "INVALID_EVENT_HASH"
  );
  assert.equal(anchor.inspect().length, 0);
});
