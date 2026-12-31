const HASH = /^[0-9a-f]{64}$/;

const FIELDS = Object.freeze({
  witness_head: ["namespace", "authority_epoch", "shard_map_version", "shard_id", "sequence", "event_hash"],
  witness_ancestor: ["namespace", "authority_epoch", "shard_map_version", "shard_id", "sequence", "event_hash", "witness_head_sequence", "witness_head_event_hash", "proof_hash", "witness_key_id", "witness_key_epoch"],
  anchor_state: ["namespace", "authority_epoch", "shard_map_version", "shard_id", "sequence", "previous_event_hash", "event_hash", "checkpoint_hash", "checkpoint_time_ms"],
  keyset_state: ["authority_id", "bootstrap_root_key_id", "bootstrap_root_digest", "keyset_epoch", "checkpoint_hash", "issued_at_ms"],
  observed_anchor: ["namespace", "authority_epoch", "shard_map_version", "shard_id", "sequence", "event_hash", "checkpoint_hash"],
  observed_keyset: ["authority_id", "bootstrap_root_key_id", "bootstrap_root_digest", "keyset_epoch", "checkpoint_hash"]
});

function exactObject(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== "string" || !fields.includes(key))) return false;
  return keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, "value") && descriptor.enumerable;
  });
}

function nonEmpty(value) {
  return typeof value === "string" && value.length > 0;
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validHash(value) {
  return typeof value === "string" && HASH.test(value);
}

function validEvidence(input) {
  if (!exactObject(input, Object.keys(FIELDS))) return false;
  for (const [name, fields] of Object.entries(FIELDS)) {
    if (name === "witness_ancestor" && input[name] === null) continue;
    if (!exactObject(input[name], fields)) return false;
  }

  const { witness_head: witness, witness_ancestor: ancestor, anchor_state: anchor, keyset_state: keyset,
    observed_anchor: observedAnchor, observed_keyset: observedKeyset } = input;

  if (![witness.namespace, witness.shard_map_version, witness.shard_id,
    anchor.namespace, anchor.shard_map_version, anchor.shard_id,
    observedAnchor.namespace, observedAnchor.shard_map_version, observedAnchor.shard_id,
    keyset.authority_id, keyset.bootstrap_root_key_id,
    observedKeyset.authority_id, observedKeyset.bootstrap_root_key_id].every(nonEmpty)) return false;
  if (![witness.authority_epoch, anchor.authority_epoch, observedAnchor.authority_epoch].every(positive)) return false;

  if (![witness.sequence, anchor.sequence, anchor.checkpoint_time_ms,
    observedAnchor.sequence, keyset.keyset_epoch, keyset.issued_at_ms,
    observedKeyset.keyset_epoch].every(positive)) return false;
  if (ancestor && (![ancestor.namespace, ancestor.shard_map_version, ancestor.shard_id, ancestor.witness_key_id].every(nonEmpty) ||
      ![ancestor.authority_epoch, ancestor.sequence, ancestor.witness_head_sequence, ancestor.witness_key_epoch].every(positive) ||
      ![ancestor.event_hash, ancestor.witness_head_event_hash, ancestor.proof_hash].every(validHash))) return false;

  return [witness.event_hash, anchor.previous_event_hash, anchor.event_hash, anchor.checkpoint_hash,
    observedAnchor.event_hash, observedAnchor.checkpoint_hash,
    keyset.checkpoint_hash, keyset.bootstrap_root_digest,
    observedKeyset.checkpoint_hash, observedKeyset.bootstrap_root_digest].every(validHash);
}

function result(status, reason) {
  return Object.freeze({ status, reason });
}

/**
 * Compare already-authenticated authority read results and already-verified
 * checkpoint states. This function performs consistency comparison only:
 * it does not authenticate adapters, verify signatures, persist high-water
 * state, or establish administrative independence.
 */
export function reconcileReplayRegistryHighWaterV2(input) {
  try {
    if (!validEvidence(input)) return result("UNKNOWN", "INCOMPLETE_OR_INVALID_EVIDENCE");

    const { witness_head: witness, witness_ancestor: ancestor, anchor_state: anchor, keyset_state: keyset,
      observed_anchor: observedAnchor, observed_keyset: observedKeyset } = input;

    if (observedAnchor.namespace !== anchor.namespace ||
        observedAnchor.shard_map_version !== anchor.shard_map_version ||
        observedAnchor.shard_id !== anchor.shard_id) {
      return result("QUARANTINED", "THIRD_DOMAIN_ANCHOR_SCOPE_MISMATCH");
    }
    if (observedAnchor.sequence > anchor.sequence) {
      if (observedAnchor.authority_epoch < anchor.authority_epoch) {
        return result("QUARANTINED", "THIRD_DOMAIN_ANCHOR_EPOCH_SEQUENCE_CONFLICT");
      }
      return result("UNKNOWN", "LOCAL_ANCHOR_BEHIND_THIRD_DOMAIN");
    }
    if (observedAnchor.sequence < anchor.sequence) {
      if (observedAnchor.authority_epoch > anchor.authority_epoch) {
        return result("QUARANTINED", "THIRD_DOMAIN_ANCHOR_EPOCH_SEQUENCE_CONFLICT");
      }
      return result("PENDING_OBSERVATION", "ANCHOR_HEAD_NOT_YET_EXTERNALLY_WITNESSED");
    }
    if (observedAnchor.authority_epoch !== anchor.authority_epoch) {
      return result("QUARANTINED", "THIRD_DOMAIN_ANCHOR_SCOPE_MISMATCH");
    }
    if (observedAnchor.event_hash !== anchor.event_hash ||
        observedAnchor.checkpoint_hash !== anchor.checkpoint_hash) {
      return result("QUARANTINED", "THIRD_DOMAIN_ANCHOR_FORK");
    }

    if (observedKeyset.authority_id !== keyset.authority_id) {
      return result("QUARANTINED", "THIRD_DOMAIN_KEYSET_SCOPE_MISMATCH");
    }
    if (observedKeyset.bootstrap_root_key_id !== keyset.bootstrap_root_key_id ||
        observedKeyset.bootstrap_root_digest !== keyset.bootstrap_root_digest) {
      return result("QUARANTINED", "THIRD_DOMAIN_KEYSET_ROOT_MISMATCH");
    }
    if (observedKeyset.keyset_epoch > keyset.keyset_epoch) {
      return result("UNKNOWN", "LOCAL_KEYSET_BEHIND_THIRD_DOMAIN");
    }
    if (observedKeyset.keyset_epoch < keyset.keyset_epoch) {
      return result("PENDING_OBSERVATION", "KEYSET_HEAD_NOT_YET_EXTERNALLY_WITNESSED");
    }
    if (observedKeyset.checkpoint_hash !== keyset.checkpoint_hash) {
      return result("QUARANTINED", "THIRD_DOMAIN_KEYSET_FORK");
    }

    if (witness.namespace !== anchor.namespace ||
        witness.shard_map_version !== anchor.shard_map_version ||
        witness.shard_id !== anchor.shard_id) {
      return result("QUARANTINED", "WITNESS_ANCHOR_SCOPE_MISMATCH");
    }

    if (anchor.sequence < witness.sequence) {
      if (!ancestor) return result("UNKNOWN", "WITNESS_ANCESTRY_REQUIRED_FOR_ARCHIVE_LAG");
      if (ancestor.namespace !== anchor.namespace ||
          ancestor.authority_epoch !== anchor.authority_epoch ||
          ancestor.shard_map_version !== anchor.shard_map_version ||
          ancestor.shard_id !== anchor.shard_id) {
        return result("QUARANTINED", "WITNESS_ANCESTRY_SCOPE_MISMATCH");
      }
      if (ancestor.authority_epoch > witness.authority_epoch) {
        return result("QUARANTINED", "WITNESS_AUTHORITY_EPOCH_REGRESSION");
      }
      if (ancestor.sequence !== anchor.sequence) {
        return result("UNKNOWN", "WITNESS_ANCESTRY_SEQUENCE_MISMATCH");
      }
      if (ancestor.event_hash !== anchor.event_hash) {
        return result("QUARANTINED", "WITNESS_ANCHOR_ANCESTRY_FORK");
      }
      if (ancestor.witness_head_sequence !== witness.sequence ||
          ancestor.witness_head_event_hash !== witness.event_hash) {
        return result("UNKNOWN", "WITNESS_ANCESTRY_HEAD_BINDING_MISMATCH");
      }
      return result("PENDING_ARCHIVE", "ANCHOR_BEHIND_WITNESS");
    }
    if (anchor.sequence > witness.sequence) {
      return result("QUARANTINED", "ANCHOR_AHEAD_OF_WITNESS");
    }
    if (witness.authority_epoch !== anchor.authority_epoch) {
      return result("QUARANTINED", "WITNESS_ANCHOR_AUTHORITY_EPOCH_MISMATCH");
    }
    if (anchor.event_hash !== witness.event_hash) {
      return result("QUARANTINED", "WITNESS_ANCHOR_EVENT_FORK");
    }

    return result("CONSISTENT", "ALL_HIGH_WATER_HEADS_MATCH");
  } catch {
    return result("UNKNOWN", "INCOMPLETE_OR_INVALID_EVIDENCE");
  }
}
