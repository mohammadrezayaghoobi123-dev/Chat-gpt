import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTHORITY_ERROR_CODES,
  ReplayAuthorityError,
  assertAnchorAuthority,
  assertWitnessAuthority
} from "../src/replay-authority.js";
import { createInMemoryAuthorities } from "./helpers/replay-authority-fakes.js";

const identity = "replay-registry-v1:issuer/repo/123/456/1";
const request = (overrides = {}) => ({
  operation_id: "operation-001",
  request_hash: "a".repeat(64),
  identity_key: identity,
  record_sha256: "b".repeat(64),
  namespace: "staging",
  shard_map_version: "v1",
  shard_id: "shard-07",
  expected_sequence: 0,
  expected_event_hash: "0".repeat(64),
  ...overrides
});

test("authority adapters fail closed when a required protocol method is absent", () => {
  assert.throws(() => assertWitnessAuthority({ append() {} }), error =>
    error instanceof ReplayAuthorityError &&
    error.code === AUTHORITY_ERROR_CODES.INVALID_ADAPTER
  );
  assert.throws(() => assertAnchorAuthority({ append() {} }), error =>
    error instanceof ReplayAuthorityError &&
    error.code === AUTHORITY_ERROR_CODES.INVALID_ADAPTER
  );
  assert.throws(() => assertWitnessAuthority({
    append() {}, lookupByOperation() {}, getHead() {}, readEvents() {}
  }), error => error.code === AUTHORITY_ERROR_CODES.INVALID_ADAPTER);
});

test("authority errors expose stable codes and retryability without leaking provider details", () => {
  const error = new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Witness unavailable", {
    retryable: true
  });
  assert.equal(error.code, "AUTHORITY_UNAVAILABLE");
  assert.equal(error.retryable, true);
  assert.equal(error.name, "ReplayAuthorityError");
});

test("Witness append is idempotent for the same operation and canonical request", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request());
  const retry = await witness.append(request());
  assert.equal(first.status, "CONSUMED");
  assert.equal(retry.status, "CONSUMED");
  assert.deepEqual(retry.receipt, first.receipt);
  assert.equal(retry.idempotent_replay, true);
  assert.equal(await witness.eventCount("shard-07"), 1);
});

test("Witness rejects operation-id reuse with a changed request hash", async () => {
  const { witness } = createInMemoryAuthorities();
  await witness.append(request());
  await assert.rejects(
    witness.append(request({ request_hash: "c".repeat(64) })),
    error => error.code === "OPERATION_ID_CONFLICT"
  );
  assert.equal(await witness.eventCount("shard-07"), 1);
});

test("Witness enforces identity uniqueness independently of operation identity", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request());
  const replay = await witness.append(request({
    operation_id: "operation-002",
    expected_sequence: 1,
    expected_event_hash: first.receipt.event_hash
  }));
  assert.equal(replay.status, "REPLAY");
  const conflict = await witness.append(request({
    operation_id: "operation-003",
    request_hash: "d".repeat(64),
    record_sha256: "e".repeat(64),
    expected_sequence: 2,
    expected_event_hash: replay.receipt.event_hash
  }));
  assert.equal(conflict.status, "IDENTITY_CONFLICT");
  assert.equal(await witness.eventCount("shard-07"), 3);
});

test("Witness compare-and-swap prevents stale shard heads and sequence reuse", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request());
  await assert.rejects(
    witness.append(request({
      operation_id: "operation-002",
      expected_sequence: 0,
      expected_event_hash: "0".repeat(64)
    })),
    error => error.code === "STALE_HEAD"
  );
  const second = await witness.append(request({
    operation_id: "operation-002",
    expected_sequence: 1,
    expected_event_hash: first.receipt.event_hash
  }));
  assert.equal(second.receipt.sequence, 2);
});

test("Witness resolves a commit whose acknowledgement is lost without allocating a second event", async () => {
  const { witness, faults } = createInMemoryAuthorities();
  faults.witness.dropNextAppendAcknowledgement = true;
  await assert.rejects(witness.append(request()), error =>
    error.code === "ACKNOWLEDGEMENT_LOST" && error.retryable === true
  );
  const recovered = await witness.lookupByOperation({
    operation_id: "operation-001",
    identity_key: identity,
    request_hash: "a".repeat(64)
  });
  assert.equal(recovered.status, "COMMITTED");
  const retry = await witness.append(request());
  assert.deepEqual(retry.receipt, recovered.receipt);
  assert.equal(await witness.eventCount("shard-07"), 1);
});

test("Anchor retains complete event envelopes and returns the same record after a lost acknowledgement", async () => {
  const { witness, anchor, faults } = createInMemoryAuthorities();
  const committed = await witness.append(request());
  faults.anchor.dropNextAppendAcknowledgement = true;
  await assert.rejects(anchor.append(committed.receipt), error =>
    error.code === "ACKNOWLEDGEMENT_LOST" && error.retryable === true
  );
  const recovered = await anchor.lookupEvent({
    shard_id: "shard-07",
    sequence: 1,
    event_hash: committed.receipt.event_hash
  });
  assert.deepEqual(recovered.receipt, committed.receipt);
  const retry = await anchor.append(committed.receipt);
  assert.equal(retry.status, "ANCHORED");
  assert.equal(retry.idempotent_replay, true);
  assert.equal(await anchor.eventCount("shard-07"), 1);
});

test("Anchor rejects a fork, a sequence gap, and a wrong previous-event hash", async () => {
  const { witness, anchor } = createInMemoryAuthorities();
  const first = await witness.append(request());
  await anchor.append(first.receipt);
  await assert.rejects(
    anchor.append({ ...first.receipt, event_hash: "f".repeat(64) }),
    error => error.code === "ANCHOR_FORK"
  );
  await assert.rejects(
    anchor.append({ ...first.receipt, sequence: 3 }),
    error => error.code === "ANCHOR_SEQUENCE_GAP"
  );
  await assert.rejects(
    anchor.append({
      ...first.receipt,
      sequence: 2,
      previous_event_hash: "f".repeat(64),
      event_hash: "e".repeat(64)
    }),
    error => error.code === "ANCHOR_PREVIOUS_HASH_MISMATCH"
  );
  assert.equal(await anchor.eventCount("shard-07"), 1);
});

test("Witness and Anchor expose independently readable monotonic shard heads", async () => {
  const { witness, anchor } = createInMemoryAuthorities();
  const first = await witness.append(request());
  await anchor.append(first.receipt);
  const witnessHead = await witness.getHead({ shard_id: "shard-07" });
  const anchorHead = await anchor.getHead({ shard_id: "shard-07" });
  assert.deepEqual(anchorHead, witnessHead);
  assert.equal(witnessHead.sequence, 1);
  assert.equal(witnessHead.event_hash, first.receipt.event_hash);
});

test("unavailable authority calls return typed retryable failures and do not mutate state", async () => {
  const { witness, faults } = createInMemoryAuthorities();
  faults.witness.unavailable = true;
  await assert.rejects(witness.append(request()), error =>
    error instanceof ReplayAuthorityError &&
    error.code === AUTHORITY_ERROR_CODES.UNAVAILABLE &&
    error.retryable === true
  );
  assert.equal(await witness.eventCount("shard-07"), 0);
});

test("Witness operation idempotency is namespace-wide across shard-map epochs", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request({ shard_map_version: "v1", shard_id: "shard-old" }));
  const retry = await witness.append(request({
    shard_map_version: "v2",
    shard_id: "shard-new",
    expected_sequence: 0,
    expected_event_hash: "0".repeat(64)
  }));

  assert.equal(retry.idempotent_replay, true);
  assert.deepEqual(retry.receipt, first.receipt);
  const lookup = await witness.lookupByOperation({
    operation_id: "operation-001",
    identity_key: identity,
    request_hash: "a".repeat(64),
    namespace: "staging",
    shard_map_version: "v2"
  });
  assert.equal(lookup.status, "COMMITTED");
  assert.deepEqual(lookup.receipt, first.receipt);
  assert.equal(await witness.eventCount("shard-old"), 1);
  assert.equal(await witness.eventCount("shard-new"), 0);
});

test("Witness consuming identity uniqueness spans shard-map epochs within a namespace", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request({ shard_map_version: "v1", shard_id: "shard-old" }));
  const secondEpochAttempt = await witness.append(request({
    operation_id: "operation-epoch-two",
    shard_map_version: "v2",
    shard_id: "shard-new",
    expected_sequence: 0,
    expected_event_hash: "0".repeat(64)
  }));

  assert.equal(first.status, "CONSUMED");
  assert.equal(secondEpochAttempt.status, "REPLAY");
  assert.equal(secondEpochAttempt.receipt.outcome, "REPLAY");
  assert.equal(await witness.eventCount("shard-old"), 1);
  assert.equal(await witness.eventCount("shard-new", { shard_map_version: "v2" }), 1);
});

test("Witness namespace isolation remains intact when identity and operation ids match", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request({ namespace: "tenant-a", shard_id: "shared-shard" }));
  const otherNamespace = await witness.append(request({ namespace: "tenant-b", shard_id: "shared-shard" }));

  assert.equal(first.status, "CONSUMED");
  assert.equal(otherNamespace.status, "CONSUMED");
  assert.notDeepEqual(otherNamespace.receipt, first.receipt);
});


test("Anchor stream heads and reads are scoped by namespace and shard-map epoch", async () => {
  const { witness, anchor } = createInMemoryAuthorities();
  const first = await witness.append(request({ namespace: "tenant-a", shard_map_version: "v1", shard_id: "shared-shard" }));
  const nextEpoch = await witness.append(request({
    namespace: "tenant-a",
    operation_id: "operation-epoch-two",
    shard_map_version: "v2",
    shard_id: "shared-shard",
    expected_sequence: 0,
    expected_event_hash: "0".repeat(64)
  }));
  const otherTenant = await witness.append(request({ namespace: "tenant-b", shard_map_version: "v1", shard_id: "shared-shard" }));

  await anchor.append(first.receipt);
  await anchor.append(nextEpoch.receipt);
  await anchor.append(otherTenant.receipt);

  assert.equal((await anchor.getHead({ namespace: "tenant-a", shard_map_version: "v1", shard_id: "shared-shard" })).event_hash, first.receipt.event_hash);
  assert.equal((await anchor.getHead({ namespace: "tenant-a", shard_map_version: "v2", shard_id: "shared-shard" })).event_hash, nextEpoch.receipt.event_hash);
  assert.equal((await anchor.getHead({ namespace: "tenant-b", shard_map_version: "v1", shard_id: "shared-shard" })).event_hash, otherTenant.receipt.event_hash);
  assert.equal((await anchor.readEvents({ namespace: "tenant-a", shard_map_version: "v2", shard_id: "shared-shard" })).length, 1);
});

test("Anchor rejects reuse of one event hash at a different immutable locator", async () => {
  const { witness, anchor } = createInMemoryAuthorities();
  const first = await witness.append(request());
  await anchor.append(first.receipt);

  await assert.rejects(
    anchor.append({ ...first.receipt, shard_id: "different-shard" }),
    error => error.code === AUTHORITY_ERROR_CODES.ANCHOR_FORK
  );
});


test("Witness identity lookup returns the namespace-wide consuming binding across epochs", async () => {
  const { witness } = createInMemoryAuthorities();
  const first = await witness.append(request({ shard_map_version: "v1", shard_id: "shard-old" }));
  const retryInNewEpoch = await witness.append(request({
    operation_id: "operation-epoch-two",
    shard_map_version: "v2",
    shard_id: "shard-new",
    expected_sequence: 0,
    expected_event_hash: "0".repeat(64)
  }));
  const binding = await witness.lookupIdentity({ namespace: "staging", identity_key: identity });
  const otherNamespace = await witness.lookupIdentity({ namespace: "other-tenant", identity_key: identity });

  assert.equal(retryInNewEpoch.status, "REPLAY");
  assert.equal(binding.status, "CONSUMED");
  assert.deepEqual(binding.receipt, first.receipt);
  assert.equal(otherNamespace.status, "NOT_FOUND");
});
