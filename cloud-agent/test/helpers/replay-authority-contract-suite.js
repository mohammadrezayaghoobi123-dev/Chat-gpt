import { AUTHORITY_ERROR_CODES, ReplayAuthorityError } from "../../src/replay-authority.js";
import assert from "node:assert/strict";

const identity = "replay-registry-v1:issuer/repo/123/456/1";

function registerWitnessContracts(test, createAuthorities, createRequest) {
  test("Witness append is idempotent for the same operation and canonical request", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest());
    const retry = await witness.append(createRequest());
    assert.equal(first.status, "CONSUMED");
    assert.equal(retry.status, "CONSUMED");
    assert.deepEqual(retry.receipt, first.receipt);
    assert.equal(retry.idempotent_replay, true);
    assert.deepEqual(await witness.readEvents({ shard_id: "shard-07" }), [first.receipt]);
  });

  test("Witness rejects operation-id reuse with a changed request hash", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest());
    await assert.rejects(
      witness.append(createRequest({ request_hash: "c".repeat(64) })),
      error => error.code === "OPERATION_ID_CONFLICT"
    );
    assert.deepEqual(await witness.readEvents({ shard_id: "shard-07" }), [first.receipt]);
  });

  test("Witness enforces identity uniqueness independently of operation identity", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest());
    const replay = await witness.append(createRequest({
      operation_id: "operation-002",
      expected_sequence: 1,
      expected_event_hash: first.receipt.event_hash
    }));
    assert.equal(replay.status, "REPLAY");
    const conflict = await witness.append(createRequest({
      operation_id: "operation-003",
      request_hash: "d".repeat(64),
      record_sha256: "e".repeat(64),
      expected_sequence: 2,
      expected_event_hash: replay.receipt.event_hash
    }));
    assert.equal(conflict.status, "IDENTITY_CONFLICT");
    assert.deepEqual(
      (await witness.readEvents({ shard_id: "shard-07" })).map(event => event.outcome),
      ["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"]
    );
  });

  test("Witness compare-and-swap prevents stale shard heads and sequence reuse", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest());
    await assert.rejects(
      witness.append(createRequest({
        operation_id: "operation-002",
        expected_sequence: 0,
        expected_event_hash: "0".repeat(64)
      })),
      error => error.code === "STALE_HEAD"
    );
    const second = await witness.append(createRequest({
      operation_id: "operation-002",
      expected_sequence: 1,
      expected_event_hash: first.receipt.event_hash
    }));
    assert.equal(second.receipt.sequence, 2);
    assert.deepEqual(
      (await witness.readEvents({ shard_id: "shard-07" })).map(event => event.sequence),
      [1, 2]
    );
  });

  test("Witness resolves a commit whose acknowledgement is lost without allocating a second event", async () => {
    const { witness, faultInjector } = createAuthorities();
    faultInjector.dropNextAppendAcknowledgement("witness");
    await assert.rejects(witness.append(createRequest()), error =>
      error.code === "ACKNOWLEDGEMENT_LOST" && error.retryable === true
    );
    const recovered = await witness.lookupByOperation({
      operation_id: "operation-001",
      identity_key: identity,
      request_hash: "a".repeat(64)
    });
    assert.equal(recovered.status, "COMMITTED");
    const retry = await witness.append(createRequest());
    assert.deepEqual(retry.receipt, recovered.receipt);
    assert.deepEqual(await witness.readEvents({ shard_id: "shard-07" }), [recovered.receipt]);
  });

  test("Witness operation idempotency is namespace-wide across shard-map epochs", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest({ shard_map_version: "v1", shard_id: "shard-old" }));
    const retry = await witness.append(createRequest({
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
    assert.deepEqual(await witness.readEvents({ shard_map_version: "v1", shard_id: "shard-old" }), [first.receipt]);
    assert.deepEqual(await witness.readEvents({ shard_map_version: "v2", shard_id: "shard-new" }), []);
  });

  test("Witness consuming identity uniqueness spans shard-map epochs within a namespace", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest({ shard_map_version: "v1", shard_id: "shard-old" }));
    const secondEpochAttempt = await witness.append(createRequest({
      operation_id: "operation-epoch-two",
      shard_map_version: "v2",
      shard_id: "shard-new",
      expected_sequence: 0,
      expected_event_hash: "0".repeat(64)
    }));
    assert.equal(first.status, "CONSUMED");
    assert.equal(secondEpochAttempt.status, "REPLAY");
    assert.equal(secondEpochAttempt.receipt.outcome, "REPLAY");
    assert.deepEqual(await witness.readEvents({ shard_map_version: "v1", shard_id: "shard-old" }), [first.receipt]);
    assert.deepEqual(await witness.readEvents({ shard_map_version: "v2", shard_id: "shard-new" }), [secondEpochAttempt.receipt]);
  });

  test("Witness namespace isolation remains intact when identity and operation ids match", async () => {
    const { witness } = createAuthorities();
    const sharedIdentifier = "shared-operation-and-identity";
    const first = await witness.append(createRequest({
      namespace: "tenant-a",
      operation_id: sharedIdentifier,
      identity_key: sharedIdentifier,
      shard_id: "shared-shard"
    }));
    const otherNamespace = await witness.append(createRequest({
      namespace: "tenant-b",
      operation_id: sharedIdentifier,
      identity_key: sharedIdentifier,
      shard_id: "shared-shard"
    }));
    assert.equal(first.status, "CONSUMED");
    assert.equal(otherNamespace.status, "CONSUMED");
    assert.equal(first.receipt.operation_id, sharedIdentifier);
    assert.equal(first.receipt.identity_key, sharedIdentifier);
    assert.equal(otherNamespace.receipt.operation_id, sharedIdentifier);
    assert.equal(otherNamespace.receipt.identity_key, sharedIdentifier);
    assert.notDeepEqual(otherNamespace.receipt, first.receipt);
    assert.deepEqual(await witness.readEvents({ namespace: "tenant-a", shard_id: "shared-shard" }), [first.receipt]);
    assert.deepEqual(await witness.readEvents({ namespace: "tenant-b", shard_id: "shared-shard" }), [otherNamespace.receipt]);
  });

  test("Witness identity lookup returns the namespace-wide consuming binding across epochs", async () => {
    const { witness } = createAuthorities();
    const first = await witness.append(createRequest({ shard_map_version: "v1", shard_id: "shard-old" }));
    const retryInNewEpoch = await witness.append(createRequest({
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
}

function registerAnchorContracts(test, createAuthorities, createRequest) {
  test("Anchor retains complete event envelopes and returns the same record after a lost acknowledgement", async () => {
    const { witness, anchor, faultInjector } = createAuthorities();
    const committed = await witness.append(createRequest());
    faultInjector.dropNextAppendAcknowledgement("anchor");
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
    assert.deepEqual(await anchor.readEvents({ shard_id: "shard-07" }), [committed.receipt]);
  });

  test("Anchor rejects a fork, a sequence gap, and a wrong previous-event hash", async () => {
    const { witness, anchor } = createAuthorities();
    const first = await witness.append(createRequest());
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
    assert.deepEqual(await anchor.readEvents({ shard_id: "shard-07" }), [first.receipt]);
  });

  test("Witness and Anchor expose independently readable monotonic shard heads", async () => {
    const { witness, anchor } = createAuthorities();
    const first = await witness.append(createRequest());
    await anchor.append(first.receipt);
    const witnessHead = await witness.getHead({ shard_id: "shard-07" });
    const anchorHead = await anchor.getHead({ shard_id: "shard-07" });
    assert.deepEqual(anchorHead, witnessHead);
    assert.equal(witnessHead.sequence, 1);
    assert.equal(witnessHead.event_hash, first.receipt.event_hash);
  });

  test("unavailable authority calls return typed retryable failures and do not mutate state", async () => {
    const { witness, anchor, faultInjector } = createAuthorities();
    const committed = await witness.append(createRequest());
    const isUnavailable = error =>
      error instanceof ReplayAuthorityError &&
      error.code === AUTHORITY_ERROR_CODES.UNAVAILABLE && error.retryable === true;

    faultInjector.setUnavailable("witness", true);
    await assert.rejects(witness.append(createRequest()), isUnavailable);
    faultInjector.setUnavailable("witness", false);
    assert.deepEqual(await witness.readEvents({ shard_id: "shard-07" }), [committed.receipt]);

    faultInjector.setUnavailable("anchor", true);
    await assert.rejects(anchor.append(committed.receipt), isUnavailable);
    await assert.rejects(anchor.lookupEvent({
      shard_id: "shard-07",
      sequence: 1,
      event_hash: committed.receipt.event_hash
    }), isUnavailable);
    await assert.rejects(anchor.getHead({ shard_id: "shard-07" }), isUnavailable);
    await assert.rejects(anchor.readEvents({ shard_id: "shard-07" }), isUnavailable);
    faultInjector.setUnavailable("anchor", false);

    assert.deepEqual(await anchor.getHead({ shard_id: "shard-07" }), {
      shard_id: "shard-07",
      sequence: 0,
      event_hash: "0".repeat(64)
    });
    assert.deepEqual(await anchor.readEvents({ shard_id: "shard-07" }), []);
    assert.deepEqual(await anchor.lookupEvent({
      shard_id: "shard-07",
      sequence: 1,
      event_hash: committed.receipt.event_hash
    }), { status: "NOT_FOUND" });
  });

  test("Anchor stream heads and reads are scoped by namespace and shard-map epoch", async () => {
    const { witness, anchor } = createAuthorities();
    const first = await witness.append(createRequest({ namespace: "tenant-a", shard_map_version: "v1", shard_id: "shared-shard" }));
    const nextEpoch = await witness.append(createRequest({
      namespace: "tenant-a",
      operation_id: "operation-epoch-two",
      shard_map_version: "v2",
      shard_id: "shared-shard",
      expected_sequence: 0,
      expected_event_hash: "0".repeat(64)
    }));
    const otherTenant = await witness.append(createRequest({ namespace: "tenant-b", shard_map_version: "v1", shard_id: "shared-shard" }));
    await anchor.append(first.receipt);
    await anchor.append(nextEpoch.receipt);
    await anchor.append(otherTenant.receipt);
    assert.equal((await anchor.getHead({ namespace: "tenant-a", shard_map_version: "v1", shard_id: "shared-shard" })).event_hash, first.receipt.event_hash);
    assert.equal((await anchor.getHead({ namespace: "tenant-a", shard_map_version: "v2", shard_id: "shared-shard" })).event_hash, nextEpoch.receipt.event_hash);
    assert.equal((await anchor.getHead({ namespace: "tenant-b", shard_map_version: "v1", shard_id: "shared-shard" })).event_hash, otherTenant.receipt.event_hash);
    assert.deepEqual(
      await anchor.readEvents({ namespace: "tenant-a", shard_map_version: "v2", shard_id: "shared-shard" }),
      [nextEpoch.receipt]
    );
  });

  test("Anchor rejects reuse of one event hash at a different immutable locator", async () => {
    const { witness, anchor } = createAuthorities();
    const first = await witness.append(createRequest());
    await anchor.append(first.receipt);
    await assert.rejects(
      anchor.append({ ...first.receipt, shard_id: "different-shard" }),
      error => error.code === "ANCHOR_FORK"
    );
    assert.deepEqual(await anchor.readEvents({ shard_id: "shard-07" }), [first.receipt]);
    assert.deepEqual(await anchor.readEvents({ shard_id: "different-shard" }), []);
  });
}

export function registerReplayAuthorityContractSuite({ test, createAuthorities, createRequest }) {
  if (typeof test !== "function" || typeof createAuthorities !== "function" || typeof createRequest !== "function") {
    throw new TypeError("Replay authority contract suite requires test, createAuthorities, and createRequest functions.");
  }
  registerWitnessContracts(test, createAuthorities, createRequest);
  registerAnchorContracts(test, createAuthorities, createRequest);
}
