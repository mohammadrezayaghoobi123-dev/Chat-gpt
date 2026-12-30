import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { hashReplayEvent } from "../src/replay-receipt.js";
import {
  ANCHOR_APPEND_STATUS, ANCHOR_PROTOCOL_VERSION, BUSINESS_OUTCOME, FINALIZE_STATUS,
  OPERATION_REQUEST_HASH_DOMAIN, OPERATION_STATUS, REPLAY_REGISTRY_GENESIS_HASH, replayRegistryShardId, WITNESS_APPEND_STATUS, WITNESS_PROTOCOL_VERSION
} from "../src/replay-registry-protocol.js";
import {
  InMemoryReplayAnchor, InMemoryReplayWitness, SimulatedAuthorityFailure, TEST_FAULT_POINT
} from "./support/replay-registry-authority-fakes.js";

const NAMESPACE = "tenant-master-brain";
const SHARD_MAP_VERSION = "replay-registry-v1";
const SHARD_ID = "replay-registry-v1-shard-12";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function makeRequest({
  runId = 700000, operationId = "operation-00000001", digest = DIGEST_A, shardId = SHARD_ID,
  expectedSequence = 0, expectedPreviousHash = REPLAY_REGISTRY_GENESIS_HASH
} = {}) {
  const identity = {
    issuer: "https://token.actions.githubusercontent.com",
    workflow_identity: "https://github.com/mohammadrezayaghoobi123-dev/master-brain-security-engine/.github/workflows/trusted-candidate-source-fetch.yml@refs/heads/main",
    repository_id: 1490047517, run_id: runId, run_attempt: 1
  };
  const logical = {
    namespace: NAMESPACE, shard_map_version: SHARD_MAP_VERSION, shard_id: shardId,
    epoch: 1, operation_id: operationId, identity, record_sha256: digest
  };
  const request_hash = createHash("sha256").update(JSON.stringify([
    OPERATION_REQUEST_HASH_DOMAIN,
    logical.namespace, logical.shard_map_version, logical.shard_id, logical.epoch,
    logical.operation_id, identity.issuer, identity.workflow_identity,
    identity.repository_id, identity.run_id, identity.run_attempt, logical.record_sha256
  ])).digest("hex");
  return { ...logical, request_hash, expected_sequence: expectedSequence, expected_previous_event_hash: expectedPreviousHash };
}
async function makeNextRequest(witness, options = {}) {
  const scope = { namespace: NAMESPACE, shard_map_version: SHARD_MAP_VERSION, shard_id: SHARD_ID, epoch: 1 };
  const head = await witness.getHead(scope);
  return makeRequest({ ...options, expectedSequence: head.sequence, expectedPreviousHash: head.event_hash });
}
async function appendAndAnchor(witness, anchor, request) {
  const witnessResult = await witness.append(request);
  assert.ok([WITNESS_APPEND_STATUS.WITNESS_COMMITTED, WITNESS_APPEND_STATUS.ALREADY_COMMITTED].includes(witnessResult.status));
  const anchorResult = await anchor.append(witnessResult.envelope);
  assert.ok([ANCHOR_APPEND_STATUS.ANCHORED, ANCHOR_APPEND_STATUS.ALREADY_ANCHORED].includes(anchorResult.status));
  const finalized = await witness.finalize(request, anchorResult.attestation);
  return { witnessResult, anchorResult, finalized };
}

test("publishes explicit versioned protocol and outcome statuses", () => {
  assert.equal(WITNESS_PROTOCOL_VERSION, "master-brain-replay-witness/v1");
  assert.equal(ANCHOR_PROTOCOL_VERSION, "master-brain-replay-anchor/v1");
  assert.deepEqual(Object.values(BUSINESS_OUTCOME), ["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"]);
  assert.ok(Object.values(WITNESS_APPEND_STATUS).includes("HEAD_MISMATCH"));
  assert.ok(Object.values(ANCHOR_APPEND_STATUS).includes("FORK"));
  assert.ok(Object.values(FINALIZE_STATUS).includes("RECOVERY_REQUIRED"));
});

test("commits a first consume only after Anchor retention and finalization", async () => {
  const witness = new InMemoryReplayWitness(), anchor = new InMemoryReplayAnchor(), request = makeRequest();
  const pending = await witness.append(request);
  assert.equal(pending.status, WITNESS_APPEND_STATUS.WITNESS_COMMITTED);
  assert.equal(pending.envelope.event.sequence, 1);
  assert.equal(pending.envelope.event.previous_event_hash, REPLAY_REGISTRY_GENESIS_HASH);
  assert.equal(pending.envelope.event.outcome, BUSINESS_OUTCOME.CONSUMED);
  assert.equal((await witness.getOperation(request)).status, OPERATION_STATUS.WITNESS_COMMITTED);
  const anchored = await anchor.append(pending.envelope);
  assert.equal(anchored.status, ANCHOR_APPEND_STATUS.ANCHORED);
  assert.equal((await witness.getOperation(request)).status, OPERATION_STATUS.WITNESS_COMMITTED);
  const finalized = await witness.finalize(request, anchored.attestation);
  assert.equal(finalized.status, FINALIZE_STATUS.COMMITTED);
  const operation = await witness.getOperation(request);
  assert.equal(operation.status, OPERATION_STATUS.COMMITTED);
  assert.equal(operation.request_hash, request.request_hash);
  const finalizedRetry = await witness.append(request);
  assert.equal(finalizedRetry.status, WITNESS_APPEND_STATUS.ALREADY_COMMITTED);
  assert.equal(finalizedRetry.request_hash, request.request_hash);
  assert.deepEqual(finalizedRetry.anchor_attestation, anchored.attestation);
});

test("operation ID retries are idempotent and changed requests conflict", async () => {
  const witness = new InMemoryReplayWitness(), request = makeRequest();
  const first = await witness.append(request), retry = await witness.append(request);
  assert.equal(retry.status, WITNESS_APPEND_STATUS.WITNESS_COMMITTED);
  assert.deepEqual(retry.envelope, first.envelope);
  assert.equal((await witness.getHead(request)).sequence, 1);
  assert.equal(request.request_hash, "9bd45113c031b49c4e921bc256778b3c5a0cb287b3ae37eecf7aff87382913ed");
  const laterRequest = await makeNextRequest(witness, {
    runId: 700006,
    operationId: "operation-00000002",
    digest: DIGEST_B
  });
  await witness.append(laterRequest);
  const lateRetry = await witness.append(request);
  assert.equal(lateRetry.status, WITNESS_APPEND_STATUS.WITNESS_COMMITTED);
  assert.deepEqual(lateRetry.envelope, first.envelope);
  assert.equal((await witness.getHead(request)).sequence, 2);
  const changed = makeRequest({ operationId: request.operation_id, digest: DIGEST_B });
  assert.equal((await witness.append(changed)).status, WITNESS_APPEND_STATUS.OPERATION_CONFLICT);
  assert.equal((await witness.getHead(request)).sequence, 2);
});

test("identity uniqueness distinguishes REPLAY from IDENTITY_CONFLICT without rebinding", async () => {
  const witness = new InMemoryReplayWitness(), anchor = new InMemoryReplayAnchor();
  const first = makeRequest();
  assert.equal((await appendAndAnchor(witness, anchor, first)).finalized.outcome, BUSINESS_OUTCOME.CONSUMED);
  const replayRequest = await makeNextRequest(witness, { runId: 700000, operationId: "operation-00000002", digest: DIGEST_A });
  assert.equal((await appendAndAnchor(witness, anchor, replayRequest)).finalized.outcome, BUSINESS_OUTCOME.REPLAY);
  const conflictRequest = await makeNextRequest(witness, { runId: 700000, operationId: "operation-00000003", digest: DIGEST_B });
  assert.equal((await appendAndAnchor(witness, anchor, conflictRequest)).finalized.outcome, BUSINESS_OUTCOME.IDENTITY_CONFLICT);
  assert.equal(await witness.getIdentityBinding(first), DIGEST_A);
  assert.equal((await witness.getHead(first)).sequence, 3);
});

test("same-head concurrent appends use compare-and-swap and retry the loser", async () => {
  const witness = new InMemoryReplayWitness();
  const left = makeRequest({ runId: 700000, operationId: "operation-concurrent-01" });
  const right = makeRequest({ runId: 700006, operationId: "operation-concurrent-02" });
  const [leftResult, rightResult] = await Promise.all([witness.append(left), witness.append(right)]);
  const results = [leftResult, rightResult];
  assert.equal(results.filter(x => x.status === WITNESS_APPEND_STATUS.WITNESS_COMMITTED).length, 1);
  assert.equal(results.filter(x => x.status === WITNESS_APPEND_STATUS.HEAD_MISMATCH).length, 1);
  const loser = leftResult.status === WITNESS_APPEND_STATUS.HEAD_MISMATCH ? left : right;
  const refreshed = await makeNextRequest(witness, { runId: loser.identity.run_id, operationId: loser.operation_id, digest: loser.record_sha256 });
  assert.equal(refreshed.request_hash, loser.request_hash);
  const retried = await witness.append(refreshed);
  assert.equal(retried.status, WITNESS_APPEND_STATUS.WITNESS_COMMITTED);
  assert.equal(retried.envelope.event.sequence, 2);
});

test("a pre-commit Witness failure leaves no operation; response loss after commit is recoverable", async () => {
  const witness = new InMemoryReplayWitness(), request = makeRequest();
  witness.injectFault(TEST_FAULT_POINT.WITNESS_BEFORE_APPEND);
  await assert.rejects(witness.append(request), e => e instanceof SimulatedAuthorityFailure && !e.ambiguous);
  assert.equal((await witness.getOperation(request)).status, OPERATION_STATUS.NOT_FOUND);
  witness.injectFault(TEST_FAULT_POINT.WITNESS_AFTER_APPEND);
  await assert.rejects(witness.append(request), e => e instanceof SimulatedAuthorityFailure && e.ambiguous);
  const recovered = await witness.getOperation(request);
  assert.equal(recovered.status, OPERATION_STATUS.WITNESS_COMMITTED);
  assert.deepEqual((await witness.append(request)).envelope, recovered.envelope);
  assert.equal((await witness.getHead(request)).sequence, 1);
});

test("Anchor before/after-commit failures are idempotently recoverable", async () => {
  const witness = new InMemoryReplayWitness(), anchor = new InMemoryReplayAnchor(), request = makeRequest();
  const pending = await witness.append(request);
  anchor.injectFault(TEST_FAULT_POINT.ANCHOR_BEFORE_APPEND);
  await assert.rejects(anchor.append(pending.envelope), e => e instanceof SimulatedAuthorityFailure && !e.ambiguous);
  assert.equal((await anchor.getCheckpoint(request)).sequence, 0);
  anchor.injectFault(TEST_FAULT_POINT.ANCHOR_AFTER_APPEND);
  await assert.rejects(anchor.append(pending.envelope), e => e instanceof SimulatedAuthorityFailure && e.ambiguous);
  assert.equal((await anchor.append(pending.envelope)).status, ANCHOR_APPEND_STATUS.ALREADY_ANCHORED);
  assert.equal((await anchor.readEvents(request)).length, 1);
});

test("lost finalization response is recovered by operation lookup", async () => {
  const witness = new InMemoryReplayWitness(), anchor = new InMemoryReplayAnchor(), request = makeRequest();
  const pending = await witness.append(request), anchored = await anchor.append(pending.envelope);
  witness.injectFault(TEST_FAULT_POINT.WITNESS_AFTER_FINALIZE);
  await assert.rejects(witness.finalize(request, anchored.attestation), e => e instanceof SimulatedAuthorityFailure && e.ambiguous);
  assert.equal((await witness.getOperation(request)).status, OPERATION_STATUS.COMMITTED);
  assert.equal((await witness.finalize(request, anchored.attestation)).status, FINALIZE_STATUS.ALREADY_COMMITTED);
});


test("does not finalize an operation when its ID is reused with a changed request hash", async () => {
  const witness = new InMemoryReplayWitness();
  const anchor = new InMemoryReplayAnchor();
  const request = makeRequest();
  const pending = await witness.append(request);
  const anchored = await anchor.append(pending.envelope);
  const changed = makeRequest({ operationId: request.operation_id, digest: DIGEST_B });
  const result = await witness.finalize(changed, anchored.attestation);
  assert.equal(result.status, FINALIZE_STATUS.QUARANTINED);
  assert.equal((await witness.getOperation(request)).status, OPERATION_STATUS.WITNESS_COMMITTED);
});

test("Anchor rejects tampering, gaps and same-sequence forks", async () => {
  const witness = new InMemoryReplayWitness(), anchor = new InMemoryReplayAnchor(), request = makeRequest();
  const pending = await witness.append(request);
  assert.equal((await anchor.append({ ...pending.envelope, event_hash: "0".repeat(64) })).status, ANCHOR_APPEND_STATUS.INVALID_EVENT);
  const gapEvent = { ...pending.envelope.event, sequence: 2, previous_event_hash: "1".repeat(64) };
  const gapHash = await hashReplayEvent(gapEvent);
  assert.equal((await anchor.append({ event: gapEvent, event_hash: gapHash, signature: "test-only:" + gapHash })).status, ANCHOR_APPEND_STATUS.HEAD_MISMATCH);
  assert.equal((await anchor.append(pending.envelope)).status, ANCHOR_APPEND_STATUS.ANCHORED);
  const forkEvent = { ...pending.envelope.event, record_sha256: DIGEST_B };
  const forkHash = await hashReplayEvent(forkEvent);
  assert.equal((await anchor.append({ event: forkEvent, event_hash: forkHash, signature: "test-only:" + forkHash })).status, ANCHOR_APPEND_STATUS.FORK);
});


test("recomputes identity-to-shard mapping from the fixed v1 tuple", async () => {
  assert.equal(await replayRegistryShardId(makeRequest().identity), SHARD_ID);
  assert.equal(
    await replayRegistryShardId(makeRequest({ runId: 654321 }).identity),
    "replay-registry-v1-shard-00"
  );
});

test("Witness rejects a caller-supplied shard that differs from identity mapping", async () => {
  const witness = new InMemoryReplayWitness();
  const wrongRequest = makeRequest({
    shardId: "replay-registry-v1-shard-07",
    operationId: "operation-wrong-shard-01"
  });
  assert.equal((await witness.append(wrongRequest)).status, WITNESS_APPEND_STATUS.SHARD_MISMATCH);
  assert.equal((await witness.getHead(wrongRequest)).sequence, 0);
});

test("Anchor independently rejects a validly hashed event in the wrong shard", async () => {
  const witness = new InMemoryReplayWitness();
  const anchor = new InMemoryReplayAnchor();
  const valid = await witness.append(makeRequest());
  const wrongShardEvent = { ...valid.envelope.event, shard_id: "replay-registry-v1-shard-07" };
  const wrongHash = await hashReplayEvent(wrongShardEvent);
  const wrongEnvelope = {
    event: wrongShardEvent,
    event_hash: wrongHash,
    signature: "test-only:" + wrongHash
  };
  assert.equal((await anchor.append(wrongEnvelope)).status, ANCHOR_APPEND_STATUS.INVALID_EVENT);
  assert.equal((await anchor.getCheckpoint({
    namespace: NAMESPACE,
    shard_map_version: SHARD_MAP_VERSION,
    shard_id: "replay-registry-v1-shard-07",
    epoch: 1
  })).sequence, 0);
});

test("Witness and Anchor expose the same complete ordered event archive", async () => {
  const witness = new InMemoryReplayWitness(), anchor = new InMemoryReplayAnchor(), first = makeRequest();
  const firstResult = await appendAndAnchor(witness, anchor, first);
  const second = await makeNextRequest(witness, { runId: 700006, operationId: "operation-00000002", digest: DIGEST_B });
  await appendAndAnchor(witness, anchor, second);
  const witnessEvents = await witness.readEvents(first), anchorEvents = await anchor.readEvents(first);
  assert.deepEqual(witnessEvents.map(x => x.event.sequence), [1, 2]);
  assert.deepEqual(anchorEvents.map(x => x.event.sequence), [1, 2]);
  assert.deepEqual(witnessEvents.map(x => x.event_hash), anchorEvents.map(x => x.event_hash));
  assert.equal((await anchor.append(firstResult.witnessResult.envelope)).status, ANCHOR_APPEND_STATUS.ALREADY_ANCHORED);
  assert.equal((await anchor.readEvents(first)).length, 2);
});
