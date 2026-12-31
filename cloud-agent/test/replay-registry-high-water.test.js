import assert from "node:assert/strict";
import test from "node:test";

import { reconcileReplayRegistryHighWaterV2 } from "../src/replay-registry-high-water.js";

const ZERO = "0".repeat(64);
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

const witnessHead = (overrides = {}) => ({
  namespace: "tenant-a",
  authority_epoch: 7,
  shard_map_version: "map-4",
  shard_id: "shard-07",
  sequence: 12,
  event_hash: A,
  ...overrides
});
const anchorState = (overrides = {}) => ({
  namespace: "tenant-a",
  authority_epoch: 7,
  shard_map_version: "map-4",
  shard_id: "shard-07",
  previous_event_hash: ZERO,
  sequence: 12,
  event_hash: A,
  checkpoint_hash: B,
  checkpoint_time_ms: 5000,
  ...overrides
});
const keysetState = (overrides = {}) => ({
  authority_id: "policy-root",
  bootstrap_root_key_id: "bootstrap-key-1",
  bootstrap_root_digest: "3f8b3666e79ae6e2c0c5428336ab51f729ec0a28a7998a1633fa48ce8b620577",
  keyset_epoch: 3,
  checkpoint_hash: C,
  issued_at_ms: 4000,
  ...overrides
});
const anchorObservation = (overrides = {}) => ({
  namespace: "tenant-a",
  authority_epoch: 7,
  shard_map_version: "map-4",
  shard_id: "shard-07",
  sequence: 12,
  event_hash: A,
  checkpoint_hash: B,
  ...overrides
});
const keysetObservation = (overrides = {}) => ({
  authority_id: "policy-root",
  bootstrap_root_key_id: "bootstrap-key-1",
  bootstrap_root_digest: "3f8b3666e79ae6e2c0c5428336ab51f729ec0a28a7998a1633fa48ce8b620577",
  keyset_epoch: 3,
  checkpoint_hash: C,
  ...overrides
});
const evidence = (overrides = {}) => ({
  witness_head: witnessHead(),
  witness_ancestor: null,
  anchor_state: anchorState(),
  keyset_state: keysetState(),
  observed_anchor: anchorObservation(),
  observed_keyset: keysetObservation(),
  ...overrides
});

test("authority epoch mismatch between Witness and Anchor is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    witness_head: witnessHead({ authority_epoch: 8 }),
    anchor_state: anchorState({ authority_epoch: 7 }),
    observed_anchor: anchorObservation({ authority_epoch: 7 })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_ANCHOR_AUTHORITY_EPOCH_MISMATCH" });
});

test("Witness ancestry proof must bind the exact current Witness head", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ authority_epoch: 7, sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ authority_epoch: 7, sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: {
      namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-07",
      sequence: 11, event_hash: B, witness_head_sequence: 12, witness_head_event_hash: C,
      proof_hash: A, witness_key_id: "witness-key-1", witness_key_epoch: 1
    }
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "WITNESS_ANCESTRY_HEAD_BINDING_MISMATCH" });
});

test("Witness ancestry proof with a mismatched head sequence is UNKNOWN", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: { namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-07", sequence: 11, event_hash: B, witness_head_sequence: 13, witness_head_event_hash: A, proof_hash: C, witness_key_id: "witness-key-1", witness_key_epoch: 1 }
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "WITNESS_ANCESTRY_HEAD_BINDING_MISMATCH" });
});

test("Witness ancestry proof from another authority epoch is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: { namespace: "tenant-a", authority_epoch: 8, shard_map_version: "map-4", shard_id: "shard-07", sequence: 11, event_hash: B, witness_head_sequence: 12, witness_head_event_hash: A, proof_hash: C, witness_key_id: "witness-key-1", witness_key_epoch: 1 }
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_ANCESTRY_SCOPE_MISMATCH" });
});

test("high-water reconciliation accepts matching independently scoped heads", () => {
  assert.deepEqual(reconcileReplayRegistryHighWaterV2(evidence()), {
    status: "CONSISTENT", reason: "ALL_HIGH_WATER_HEADS_MATCH"
  });
});

test("Anchor lag without a Witness ancestry proof is UNKNOWN, not PENDING_ARCHIVE", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C })
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "WITNESS_ANCESTRY_REQUIRED_FOR_ARCHIVE_LAG" });
});

test("Anchor lag with a conflicting authenticated Witness ancestor is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: {
      namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-07",
      sequence: 11, event_hash: C, witness_head_sequence: 12, witness_head_event_hash: A,
      proof_hash: C, witness_key_id: "witness-key-1", witness_key_epoch: 1
    }
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_ANCHOR_ANCESTRY_FORK" });
});
test("Witness ancestry from another immutable locator is quarantined during Anchor lag", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: { namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-08", sequence: 11, event_hash: B, witness_head_sequence: 12, witness_head_event_hash: A, proof_hash: C, witness_key_id: "witness-key-1", witness_key_epoch: 1 }
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_ANCESTRY_SCOPE_MISMATCH" });
});

test("Witness ancestry at a different sequence is UNKNOWN during Anchor lag", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: { namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-07", sequence: 10, event_hash: B, witness_head_sequence: 12, witness_head_event_hash: A, proof_hash: C, witness_key_id: "witness-key-1", witness_key_epoch: 1 }
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "WITNESS_ANCESTRY_SEQUENCE_MISMATCH" });
});

test("high-water reconciliation keeps an Anchor-behind Witness state pending when the third domain confirms that exact Anchor head", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    witness_ancestor: { namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-07", sequence: 11, event_hash: B, witness_head_sequence: 12, witness_head_event_hash: A, proof_hash: C, witness_key_id: "witness-key-1", witness_key_epoch: 1 }
  }));
  assert.deepEqual(result, { status: "PENDING_ARCHIVE", reason: "ANCHOR_BEHIND_WITNESS" });
});

test("high-water reconciliation quarantines an Anchor ahead of Witness when the third domain confirms it", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 13, event_hash: C }),
    observed_anchor: anchorObservation({ sequence: 13, event_hash: C })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "ANCHOR_AHEAD_OF_WITNESS" });
});

test("high-water reconciliation quarantines same-sequence Witness/Anchor event forks", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ event_hash: B, checkpoint_hash: C })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_ANCHOR_EVENT_FORK" });
});

test("an older third-domain Anchor observation is pending external witnessing, not proof of rollback", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ sequence: 11, event_hash: B, checkpoint_hash: C })
  }));
  assert.deepEqual(result, { status: "PENDING_OBSERVATION", reason: "ANCHOR_HEAD_NOT_YET_EXTERNALLY_WITNESSED" });
});

test("a same-sequence third-domain Anchor hash fork is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ checkpoint_hash: C })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "THIRD_DOMAIN_ANCHOR_FORK" });
});

test("high-water reconciliation does not compare Keyset epochs with Anchor sequences", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    witness_head: witnessHead({ sequence: 12 }),
    anchor_state: anchorState({ sequence: 12 }),
    keyset_state: keysetState({ keyset_epoch: 3 }),
    observed_keyset: keysetObservation({ keyset_epoch: 3 })
  }));
  assert.equal(result.status, "CONSISTENT");
});

test("an older third-domain Keyset observation is pending external witnessing, not proof of rollback", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_keyset: keysetObservation({ keyset_epoch: 2, checkpoint_hash: B })
  }));
  assert.deepEqual(result, { status: "PENDING_OBSERVATION", reason: "KEYSET_HEAD_NOT_YET_EXTERNALLY_WITNESSED" });
});

test("a same-epoch third-domain Keyset hash fork is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_keyset: keysetObservation({ checkpoint_hash: B })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "THIRD_DOMAIN_KEYSET_FORK" });
});

test("high-water reconciliation returns UNKNOWN when third-domain Keyset state is ahead", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_keyset: keysetObservation({ keyset_epoch: 4, checkpoint_hash: A })
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "LOCAL_KEYSET_BEHIND_THIRD_DOMAIN" });
});

test("third-domain Anchor state ahead of local Anchor read is UNKNOWN", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 12, event_hash: A, checkpoint_hash: B })
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "LOCAL_ANCHOR_BEHIND_THIRD_DOMAIN" });
});

test("third-domain Anchor evidence ahead is not masked by a Witness/Anchor lag", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    witness_head: witnessHead({ sequence: 13, event_hash: C }),
    anchor_state: anchorState({ sequence: 11, event_hash: B, checkpoint_hash: C }),
    observed_anchor: anchorObservation({ sequence: 12, event_hash: A, checkpoint_hash: B })
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "LOCAL_ANCHOR_BEHIND_THIRD_DOMAIN" });
});

test("third-domain Keyset observation from another authority is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_keyset: keysetObservation({ authority_id: "different-policy-root" })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "THIRD_DOMAIN_KEYSET_SCOPE_MISMATCH" });
});

test("third-domain Anchor observation from another authority epoch is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ authority_epoch: 8 })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "THIRD_DOMAIN_ANCHOR_SCOPE_MISMATCH" });
});

test("third-domain Anchor observation from another immutable locator is quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ shard_id: "shard-08" })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "THIRD_DOMAIN_ANCHOR_SCOPE_MISMATCH" });
});

test("Witness/Anchor locator mismatch is quarantined after third-domain scope matches Anchor", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    anchor_state: anchorState({ shard_id: "shard-08" }),
    observed_anchor: anchorObservation({ shard_id: "shard-08" })
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_ANCHOR_SCOPE_MISMATCH" });
});

test("high-water reconciliation fails closed on missing, extra, or malformed evidence", () => {
  assert.deepEqual(reconcileReplayRegistryHighWaterV2({}), {
    status: "UNKNOWN", reason: "INCOMPLETE_OR_INVALID_EVIDENCE"
  });
  assert.deepEqual(reconcileReplayRegistryHighWaterV2(evidence({
    witness_head: witnessHead({ sequence: -1 })
  })), { status: "UNKNOWN", reason: "INCOMPLETE_OR_INVALID_EVIDENCE" });
  const extra = evidence();
  extra.untrusted_override = true;
  assert.deepEqual(reconcileReplayRegistryHighWaterV2(extra), {
    status: "UNKNOWN", reason: "INCOMPLETE_OR_INVALID_EVIDENCE"
  });
});


test("high-water reconciliation rejects accessor-backed evidence without invoking getters", () => {
  const input = evidence();
  let invoked = false;
  Object.defineProperty(input.witness_head, "sequence", {
    enumerable: true,
    configurable: true,
    get() { invoked = true; throw new Error("untrusted getter executed"); }
  });
  assert.deepEqual(reconcileReplayRegistryHighWaterV2(input), {
    status: "UNKNOWN", reason: "INCOMPLETE_OR_INVALID_EVIDENCE"
  });
  assert.equal(invoked, false);
});

test("high-water reconciliation rejects inherited evidence fields", () => {
  const input = evidence();
  Object.setPrototypeOf(input.anchor_state, { checkpoint_hash: A });
  assert.deepEqual(reconcileReplayRegistryHighWaterV2(input), {
    status: "UNKNOWN", reason: "INCOMPLETE_OR_INVALID_EVIDENCE"
  });
});

test("Anchor lag across a monotonic authority-epoch transition remains pending when ancestry binds the old Anchor head to the current Witness head", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    witness_head: witnessHead({ authority_epoch: 8, sequence: 13, event_hash: C }),
    anchor_state: anchorState({ authority_epoch: 7, sequence: 12, event_hash: A, checkpoint_hash: B }),
    observed_anchor: anchorObservation({ authority_epoch: 7, sequence: 12, event_hash: A, checkpoint_hash: B }),
    witness_ancestor: {
      namespace: "tenant-a", authority_epoch: 7, shard_map_version: "map-4", shard_id: "shard-07",
      sequence: 12, event_hash: A, witness_head_sequence: 13, witness_head_event_hash: C,
      proof_hash: B, witness_key_id: "witness-key-1", witness_key_epoch: 1
    }
  }));
  assert.deepEqual(result, { status: "PENDING_ARCHIVE", reason: "ANCHOR_BEHIND_WITNESS" });
});
test("Anchor lag is quarantined when its proven ancestor epoch is ahead of the current Witness epoch", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    witness_head: witnessHead({ authority_epoch: 7, sequence: 13, event_hash: C }),
    anchor_state: anchorState({ authority_epoch: 8, sequence: 12, event_hash: A, checkpoint_hash: B }),
    observed_anchor: anchorObservation({ authority_epoch: 8, sequence: 12, event_hash: A, checkpoint_hash: B }),
    witness_ancestor: {
      namespace: "tenant-a", authority_epoch: 8, shard_map_version: "map-4", shard_id: "shard-07",
      sequence: 12, event_hash: A, witness_head_sequence: 13, witness_head_event_hash: C,
      proof_hash: B, witness_key_id: "witness-key-1", witness_key_epoch: 1
    }
  }));
  assert.deepEqual(result, { status: "QUARANTINED", reason: "WITNESS_AUTHORITY_EPOCH_REGRESSION" });
});

test("an older third-domain Anchor observation from a prior authority epoch is pending, not quarantined", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ authority_epoch: 6, sequence: 11, event_hash: B, checkpoint_hash: C })
  }));
  assert.deepEqual(result, { status: "PENDING_OBSERVATION", reason: "ANCHOR_HEAD_NOT_YET_EXTERNALLY_WITNESSED" });
});

test("a newer third-domain Anchor observation from a later authority epoch makes the local read UNKNOWN", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ authority_epoch: 8, sequence: 13, event_hash: C, checkpoint_hash: A })
  }));
  assert.deepEqual(result, { status: "UNKNOWN", reason: "LOCAL_ANCHOR_BEHIND_THIRD_DOMAIN" });
});

test("third-domain Anchor epoch and sequence ordering conflicts are quarantined", () => {
  const higherEpochAtLowerSequence = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ authority_epoch: 8, sequence: 11, event_hash: B, checkpoint_hash: C })
  }));
  assert.deepEqual(higherEpochAtLowerSequence, {
    status: "QUARANTINED", reason: "THIRD_DOMAIN_ANCHOR_EPOCH_SEQUENCE_CONFLICT"
  });

  const lowerEpochAtHigherSequence = reconcileReplayRegistryHighWaterV2(evidence({
    observed_anchor: anchorObservation({ authority_epoch: 6, sequence: 13, event_hash: C, checkpoint_hash: A })
  }));
  assert.deepEqual(lowerEpochAtHigherSequence, {
    status: "QUARANTINED", reason: "THIRD_DOMAIN_ANCHOR_EPOCH_SEQUENCE_CONFLICT"
  });
});


test("third-domain Keyset observation must pin the same bootstrap root identity", () => {
  const result = reconcileReplayRegistryHighWaterV2(evidence({
    observed_keyset: keysetObservation({ bootstrap_root_digest: "e".repeat(64) })
  }));
  assert.deepEqual(result, {
    status: "QUARANTINED",
    reason: "THIRD_DOMAIN_KEYSET_ROOT_MISMATCH"
  });
});
