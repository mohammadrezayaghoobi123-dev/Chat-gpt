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

function requireRequest(input) {
  if (!input || typeof input !== "object" ||
      typeof input.operation_id !== "string" ||
      typeof input.request_hash !== "string" || !SHA256.test(input.request_hash) ||
      typeof input.identity_key !== "string" ||
      typeof input.record_sha256 !== "string" || !SHA256.test(input.record_sha256) ||
      typeof input.namespace !== "string" ||
      typeof input.shard_map_version !== "string" ||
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

export function createInMemoryAuthorities() {
  const faults = {
    witness: { unavailable: false, dropNextAppendAcknowledgement: false },
    anchor: { unavailable: false, dropNextAppendAcknowledgement: false }
  };
  const eventsByShard = new Map();
  const operations = new Map();
  const identities = new Map();
  const anchoredByShard = new Map();
  const anchorEventLocations = new Map();

  const witness = {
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
        if (priorOperation.request_hash !== input.request_hash ||
            priorOperation.identity_key !== input.identity_key ||
            priorOperation.record_sha256 !== input.record_sha256) {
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

      const head = headFor(eventsByShard, input.namespace, input.shard_map_version, input.shard_id);
      if (head.sequence !== input.expected_sequence ||
          head.event_hash !== input.expected_event_hash) {
        throw new ReplayAuthorityError(
          AUTHORITY_ERROR_CODES.STALE_HEAD,
          "Witness compare-and-swap head did not match."
        );
      }

      const identityKey = scopedKey(input.namespace, input.identity_key);
      const existingIdentity = identities.get(identityKey);
      let outcome = "CONSUMED";
      if (existingIdentity) {
        outcome = existingIdentity.record_sha256 === input.record_sha256
          ? "REPLAY"
          : "IDENTITY_CONFLICT";
      }

      const event = {
        namespace: input.namespace,
        shard_map_version: input.shard_map_version,
        shard_id: input.shard_id,
        sequence: head.sequence + 1,
        previous_event_hash: head.event_hash,
        operation_id: input.operation_id,
        identity_key: input.identity_key,
        record_sha256: input.record_sha256,
        outcome
      };
      const receipt = {
        ...event,
        event_hash: hash(event)
      };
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

      const stored = clone(receipt);
      records.push(stored);
      anchoredByShard.set(anchorStreamKey, records);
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

  const faultInjector = Object.freeze({
    setUnavailable(role, unavailable) {
      if (role !== "witness" && role !== "anchor") throw new TypeError("Unknown replay authority role.");
      if (typeof unavailable !== "boolean") throw new TypeError("Unavailable flag must be boolean.");
      faults[role].unavailable = unavailable;
    },
    dropNextAppendAcknowledgement(role) {
      if (role !== "witness" && role !== "anchor") throw new TypeError("Unknown replay authority role.");
      faults[role].dropNextAppendAcknowledgement = true;
    }
  });

  return { witness, anchor, faultInjector };
}
