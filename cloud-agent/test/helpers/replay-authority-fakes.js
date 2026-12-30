import { createHash } from "node:crypto";

import {
  AUTHORITY_ERROR_CODES,
  ReplayAuthorityError
} from "../../src/replay-authority.js";

const GENESIS_HASH = "0".repeat(64);
const SHA256 = /^[0-9a-f]{64}$/;

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Test-only authority adapter: map labels are opaque test inputs, not Event v1/v2 schema validation.
function requireRequest(input) {
  if (!input || typeof input !== "object" ||
      typeof input.operation_id !== "string" ||
      typeof input.request_hash !== "string" || !SHA256.test(input.request_hash) ||
      typeof input.identity_key !== "string" ||
      typeof input.record_sha256 !== "string" || !SHA256.test(input.record_sha256) ||
      typeof input.namespace !== "string" ||
      typeof input.shard_map_version !== "string" ||
      input.shard_map_version.length === 0 ||
      typeof input.shard_id !== "string" ||
      !Number.isSafeInteger(input.expected_sequence) || input.expected_sequence < 0 ||
      typeof input.expected_event_hash !== "string" || !SHA256.test(input.expected_event_hash)) {
    throw new ReplayAuthorityError(
      AUTHORITY_ERROR_CODES.INVALID_REQUEST,
      "Witness append request is invalid."
    );
  }
}

function scopedKey(...parts) {
  return JSON.stringify(parts);
}

function headFor(events, namespace, shardMapVersion, shardId) {
  const shardEvents = events.get(scopedKey(namespace, shardMapVersion, shardId)) || [];
  const last = shardEvents.at(-1);
  return last
    ? { shard_id: shardId, sequence: last.sequence, event_hash: last.event_hash }
    : { shard_id: shardId, sequence: 0, event_hash: GENESIS_HASH };
}

function clone(value) {
  return structuredClone(value);
}

function matchesOperationBinding(record, input) {
  return record.request_hash === input.request_hash &&
    record.identity_key === input.identity_key &&
    record.record_sha256 === input.record_sha256 &&
    record.receipt.shard_map_version === input.shard_map_version &&
    record.receipt.shard_id === input.shard_id &&
    record.receipt.sequence === input.expected_sequence + 1 &&
    record.receipt.previous_event_hash === input.expected_event_hash;
}

export function createInMemoryAuthorities() {
  const faults = {
    witness: { unavailable: false, dropNextAppendAcknowledgement: false, beforeCommit: null },
    anchor: { unavailable: false, dropNextAppendAcknowledgement: false, beforeCommit: null }
  };
  const eventsByShard = new Map();
  const operations = new Map();
  const identities = new Map();
  const anchoredByShard = new Map();
  const anchorEventLocations = new Map();
  const witnessActiveMapByNamespace = new Map();
  const witnessRetiredMapsByNamespace = new Map();
  const anchorActiveMapByNamespace = new Map();
  const anchorRetiredMapsByNamespace = new Map();

  function transition(activeMaps, retiredMaps, input) {
    if (!input || typeof input.namespace !== "string" || input.namespace.length === 0 ||
        typeof input.expected_shard_map_version !== "string" || input.expected_shard_map_version.length === 0 ||
        typeof input.next_shard_map_version !== "string" || input.next_shard_map_version.length === 0 ||
        input.expected_shard_map_version === input.next_shard_map_version) return false;
    const current = activeMaps.get(input.namespace);
    if (current !== input.expected_shard_map_version) return false;
    const retired = retiredMaps.get(input.namespace);
    if (retired?.has(input.next_shard_map_version)) return false;
    if (!retiredMaps.has(input.namespace)) retiredMaps.set(input.namespace, new Set());
    retiredMaps.get(input.namespace).add(current);
    activeMaps.set(input.namespace, input.next_shard_map_version);
    return true;
  }

  const witness = {
    // Test-only seam: simulates an already verified/anchored activation; it does not verify transition certificates or routing signatures.
    transitionShardMapVersion(input) {
      return transition(witnessActiveMapByNamespace, witnessRetiredMapsByNamespace, input);
    },
    async append(input) {
      if (faults.witness.unavailable) {
        throw new ReplayAuthorityError(
          AUTHORITY_ERROR_CODES.UNAVAILABLE,
          "Witness authority is unavailable.",
          { retryable: true }
        );
      }
      requireRequest(input);
      const operationKey = scopedKey(input.namespace, input.operation_id);
      const priorOperation = operations.get(operationKey);
      if (priorOperation) {
        if (!matchesOperationBinding(priorOperation, input)) {
          throw new ReplayAuthorityError(
            AUTHORITY_ERROR_CODES.OPERATION_ID_CONFLICT,
            "Operation ID was reused with a different canonical request."
          );
        }
        return {
          status: priorOperation.receipt.outcome,
          receipt: clone(priorOperation.receipt),
          idempotent_replay: true
        };
      }

      const activeVersion = witnessActiveMapByNamespace.get(input.namespace);
      if ((activeVersion !== undefined && input.shard_map_version !== activeVersion) ||
          witnessRetiredMapsByNamespace.get(input.namespace)?.has(input.shard_map_version)) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.STALE_HEAD, "Witness shard-map version is not active.");
      }

      const head = headFor(eventsByShard, input.namespace, input.shard_map_version, input.shard_id);
      if (head.sequence !== input.expected_sequence ||
          head.event_hash !== input.expected_event_hash) {
        throw new ReplayAuthorityError(
          AUTHORITY_ERROR_CODES.STALE_HEAD,
          "Witness compare-and-swap head did not match."
        );
      }

      const identityKey = scopedKey(input.namespace, input.identity_key);
      if (typeof faults.witness.beforeCommit === "function") await faults.witness.beforeCommit(clone(input));

      const currentVersion = witnessActiveMapByNamespace.get(input.namespace);
      if ((currentVersion !== undefined && input.shard_map_version !== currentVersion) ||
          witnessRetiredMapsByNamespace.get(input.namespace)?.has(input.shard_map_version)) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.STALE_HEAD, "Witness shard-map version is not active.");
      }

      const committedOperation = operations.get(operationKey);
      if (committedOperation) {
        if (!matchesOperationBinding(committedOperation, input)) {
          throw new ReplayAuthorityError(
            AUTHORITY_ERROR_CODES.OPERATION_ID_CONFLICT,
            "Operation ID was reused with a different canonical request."
          );
        }
        return {
          status: committedOperation.receipt.outcome,
          receipt: clone(committedOperation.receipt),
          idempotent_replay: true
        };
      }

      const currentHead = headFor(eventsByShard, input.namespace, input.shard_map_version, input.shard_id);
      if (currentHead.sequence !== input.expected_sequence || currentHead.event_hash !== input.expected_event_hash) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.STALE_HEAD, "Witness compare-and-swap head did not match.");
      }

      const existingIdentity = identities.get(identityKey);
      const outcome = existingIdentity
        ? existingIdentity.record_sha256 === input.record_sha256 ? "REPLAY" : "IDENTITY_CONFLICT"
        : "CONSUMED";
      // Synthetic authority record only; this object is not a Replay Event v1/v2 wire envelope.
      const event = {
        namespace: input.namespace,
        shard_map_version: input.shard_map_version,
        shard_id: input.shard_id,
        sequence: currentHead.sequence + 1,
        previous_event_hash: currentHead.event_hash,
        operation_id: input.operation_id,
        identity_key: input.identity_key,
        record_sha256: input.record_sha256,
        outcome
      };
      const receipt = { ...event, event_hash: hash(event) };
      if (currentVersion === undefined) witnessActiveMapByNamespace.set(input.namespace, input.shard_map_version);
      const eventStreamKey = scopedKey(input.namespace, input.shard_map_version, input.shard_id);
      if (!eventsByShard.has(eventStreamKey)) eventsByShard.set(eventStreamKey, []);
      eventsByShard.get(eventStreamKey).push(clone(receipt));
      operations.set(operationKey, {
        request_hash: input.request_hash,
        identity_key: input.identity_key,
        record_sha256: input.record_sha256,
        receipt: clone(receipt)
      });
      if (!existingIdentity) {
        identities.set(identityKey, { record_sha256: input.record_sha256, receipt: clone(receipt) });
      }

      if (faults.witness.dropNextAppendAcknowledgement) {
        faults.witness.dropNextAppendAcknowledgement = false;
        throw new ReplayAuthorityError(
          AUTHORITY_ERROR_CODES.ACKNOWLEDGEMENT_LOST,
          "Witness committed the event but its acknowledgement was lost.",
          { retryable: true }
        );
      }
      return { status: outcome, receipt: clone(receipt), idempotent_replay: false };
    },

    async lookupByOperation({ operation_id, identity_key, request_hash, namespace = "staging" }) {
      if (faults.witness.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Witness authority is unavailable.", { retryable: true });
      }
      const record = operations.get(scopedKey(namespace, operation_id));
      if (!record || record.identity_key !== identity_key || record.request_hash !== request_hash) {
        return { status: "NOT_FOUND" };
      }
      return { status: "COMMITTED", receipt: clone(record.receipt) };
    },

    async lookupIdentity({ namespace = "staging", identity_key }) {
      if (faults.witness.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Witness authority is unavailable.", { retryable: true });
      }
      const record = identities.get(scopedKey(namespace, identity_key));
      if (!record) return { status: "NOT_FOUND" };
      return {
        status: "CONSUMED",
        record_sha256: record.record_sha256,
        receipt: clone(record.receipt)
      };
    },

    async getHead({ namespace = "staging", shard_map_version = "v1", shard_id }) {
      if (faults.witness.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Witness authority is unavailable.", { retryable: true });
      }
      return headFor(eventsByShard, namespace, shard_map_version, shard_id);
    },

    async readEvents({ namespace = "staging", shard_map_version = "v1", shard_id, from_sequence = 1, to_sequence = Number.MAX_SAFE_INTEGER }) {
      if (faults.witness.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Witness authority is unavailable.", { retryable: true });
      }
      return clone((eventsByShard.get(scopedKey(namespace, shard_map_version, shard_id)) || []).filter(
        event => event.sequence >= from_sequence && event.sequence <= to_sequence
      ));
    },

    async eventCount(shard_id, { namespace = "staging", shard_map_version = "v1" } = {}) {
      return (eventsByShard.get(scopedKey(namespace, shard_map_version, shard_id)) || []).length;
    }
  };

  const anchor = {
    // Test-only seam: simulates an already verified/anchored activation; it does not verify transition certificates or routing signatures.
    transitionShardMapVersion(input) {
      return transition(anchorActiveMapByNamespace, anchorRetiredMapsByNamespace, input);
    },
    async append(receipt) {
      if (faults.anchor.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Anchor authority is unavailable.", { retryable: true });
      }
      if (!receipt || typeof receipt.namespace !== "string" ||
          typeof receipt.shard_map_version !== "string" ||
          typeof receipt.shard_id !== "string" ||
          !Number.isSafeInteger(receipt.sequence) || receipt.sequence <= 0 ||
          typeof receipt.event_hash !== "string" || !SHA256.test(receipt.event_hash) ||
          typeof receipt.previous_event_hash !== "string" || !SHA256.test(receipt.previous_event_hash)) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.INVALID_REQUEST, "Anchor event envelope is invalid.");
      }
      const anchorStreamKey = scopedKey(receipt.namespace, receipt.shard_map_version, receipt.shard_id);
      const locator = scopedKey(receipt.namespace, receipt.shard_map_version, receipt.shard_id, receipt.sequence);
      const records = anchoredByShard.get(anchorStreamKey) || [];
      const existing = records.find(item => item.sequence === receipt.sequence);
      if (existing) {
        if (existing.event_hash !== receipt.event_hash) {
          throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_FORK, "Anchor rejected a conflicting event at an existing sequence.");
        }
        return { status: "ANCHORED", receipt: clone(existing), idempotent_replay: true };
      }

      const activeVersion = anchorActiveMapByNamespace.get(receipt.namespace);
      if ((activeVersion !== undefined && receipt.shard_map_version !== activeVersion) ||
          anchorRetiredMapsByNamespace.get(receipt.namespace)?.has(receipt.shard_map_version)) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.STALE_HEAD, "Anchor shard-map version is not active.");
      }

      const head = records.at(-1);
      const expectedSequence = head ? head.sequence + 1 : 1;
      const expectedHash = head ? head.event_hash : GENESIS_HASH;
      if (receipt.sequence !== expectedSequence) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_SEQUENCE_GAP, "Anchor requires contiguous event sequences.");
      }
      if (receipt.previous_event_hash !== expectedHash) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_PREVIOUS_HASH_MISMATCH, "Anchor previous-event hash did not match its head.");
      }
      const knownLocation = anchorEventLocations.get(receipt.event_hash);
      if (knownLocation && knownLocation !== locator) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_FORK, "Anchor rejected an event hash reused at another locator.");
      }

      if (typeof faults.anchor.beforeCommit === "function") await faults.anchor.beforeCommit(clone(receipt));

      const currentRecords = anchoredByShard.get(anchorStreamKey) || [];
      const committedAtLocator = currentRecords.find(item => item.sequence === receipt.sequence);
      if (committedAtLocator) {
        if (committedAtLocator.event_hash !== receipt.event_hash) {
          throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_FORK, "Anchor rejected a conflicting event at an existing sequence.");
        }
        return { status: "ANCHORED", receipt: clone(committedAtLocator), idempotent_replay: true };
      }

      const currentVersion = anchorActiveMapByNamespace.get(receipt.namespace);
      if ((currentVersion !== undefined && receipt.shard_map_version !== currentVersion) ||
          anchorRetiredMapsByNamespace.get(receipt.namespace)?.has(receipt.shard_map_version)) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.STALE_HEAD, "Anchor shard-map version is not active.");
      }

      const currentHead = currentRecords.at(-1);
      const currentSequence = currentHead ? currentHead.sequence + 1 : 1;
      const currentHash = currentHead ? currentHead.event_hash : GENESIS_HASH;
      if (receipt.sequence !== currentSequence) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_SEQUENCE_GAP, "Anchor requires contiguous event sequences.");
      }
      if (receipt.previous_event_hash !== currentHash) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_PREVIOUS_HASH_MISMATCH, "Anchor previous-event hash did not match its head.");
      }
      const currentLocation = anchorEventLocations.get(receipt.event_hash);
      if (currentLocation && currentLocation !== locator) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.ANCHOR_FORK, "Anchor rejected an event hash reused at another locator.");
      }

      if (currentVersion === undefined) anchorActiveMapByNamespace.set(receipt.namespace, receipt.shard_map_version);
      const stored = clone(receipt);
      currentRecords.push(stored);
      anchoredByShard.set(anchorStreamKey, currentRecords);
      anchorEventLocations.set(receipt.event_hash, locator);
      if (faults.anchor.dropNextAppendAcknowledgement) {
        faults.anchor.dropNextAppendAcknowledgement = false;
        throw new ReplayAuthorityError(
          AUTHORITY_ERROR_CODES.ACKNOWLEDGEMENT_LOST,
          "Anchor retained the event but its acknowledgement was lost.",
          { retryable: true }
        );
      }
      return { status: "ANCHORED", receipt: clone(stored), idempotent_replay: false };
    },

    async lookupEvent({ namespace = "staging", shard_map_version = "v1", shard_id, sequence, event_hash }) {
      if (faults.anchor.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Anchor authority is unavailable.", { retryable: true });
      }
      const record = (anchoredByShard.get(scopedKey(namespace, shard_map_version, shard_id)) || []).find(item => item.sequence === sequence);
      if (!record || record.event_hash !== event_hash) return { status: "NOT_FOUND" };
      return { status: "ANCHORED", receipt: clone(record) };
    },

    async getHead({ namespace = "staging", shard_map_version = "v1", shard_id }) {
      if (faults.anchor.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Anchor authority is unavailable.", { retryable: true });
      }
      const records = anchoredByShard.get(scopedKey(namespace, shard_map_version, shard_id)) || [];
      const last = records.at(-1);
      return last
        ? { shard_id, sequence: last.sequence, event_hash: last.event_hash }
        : { shard_id, sequence: 0, event_hash: GENESIS_HASH };
    },

    async readEvents({ namespace = "staging", shard_map_version = "v1", shard_id, from_sequence = 1, to_sequence = Number.MAX_SAFE_INTEGER }) {
      if (faults.anchor.unavailable) {
        throw new ReplayAuthorityError(AUTHORITY_ERROR_CODES.UNAVAILABLE, "Anchor authority is unavailable.", { retryable: true });
      }
      return clone((anchoredByShard.get(scopedKey(namespace, shard_map_version, shard_id)) || []).filter(
        event => event.sequence >= from_sequence && event.sequence <= to_sequence
      ));
    },

    async eventCount(shard_id, { namespace = "staging", shard_map_version = "v1" } = {}) {
      return (anchoredByShard.get(scopedKey(namespace, shard_map_version, shard_id)) || []).length;
    }
  };

  return { witness, anchor, faults };
}
