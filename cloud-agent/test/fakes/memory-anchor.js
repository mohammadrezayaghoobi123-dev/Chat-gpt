import { canonicalizeJcs, computeReplayEventHash } from "../../src/replay-receipt.js";
import {
  ANCHOR_OUTCOME,
  REPLAY_WITNESS_GENESIS_HASH
} from "../../src/replay-witness-contract.js";

function shardKey({ namespace, shard_map_version, shard_id }) {
  return canonicalizeJcs({ namespace, shard_map_version, shard_id });
}

function sameHead(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  return left.epoch === right.epoch
    && left.sequence === right.sequence
    && left.event_hash === right.event_hash;
}

function copyRecord(record) {
  return {
    outcome: record.outcome,
    event: { ...record.event, identity: { ...record.event.identity } },
    event_hash: record.event_hash,
    signature: new Uint8Array(record.signature),
    attestation_ref: record.attestation_ref,
    head: { ...record.head }
  };
}

/**
 * Deterministic append-only Anchor fake for protocol tests only.
 *
 * @param {{ verifyEvent: (event:Object,eventHash:string,signature:Uint8Array)=>Promise<boolean>|boolean, faults?:Object }} options
 */
export function createMemoryAnchor({ verifyEvent, faults = {} }) {
  if (typeof verifyEvent !== "function") {
    throw new TypeError("Memory Anchor requires an injected test-only verifyEvent callback.");
  }

  const shards = new Map();
  const activeEpochs = new Map();

  async function append(request) {
    if (faults.anchorUnavailable === true) {
      return { outcome: ANCHOR_OUTCOME.UNAVAILABLE };
    }

    const { namespace, shard_map_version, shard_id, event_hash } = request;
    const sourceEvent = request.event;
    const signature = request.signature;
    if (
      !sourceEvent || typeof sourceEvent !== "object"
      || typeof event_hash !== "string"
      || !(signature instanceof Uint8Array)
      || signature.byteLength !== 64
    ) {
      return { outcome: ANCHOR_OUTCOME.INVALID_SIGNATURE };
    }

    const event = { ...sourceEvent, identity: { ...sourceEvent.identity } };
    Object.freeze(event.identity);
    Object.freeze(event);

    let computedHash;
    try {
      computedHash = await computeReplayEventHash(event);
    } catch {
      return { outcome: ANCHOR_OUTCOME.INVALID_SIGNATURE };
    }
    if (computedHash !== event_hash) {
      return { outcome: ANCHOR_OUTCOME.INVALID_SIGNATURE };
    }

    let signatureValid;
    try {
      signatureValid = await verifyEvent(event, event_hash, new Uint8Array(signature));
    } catch {
      return { outcome: ANCHOR_OUTCOME.UNAVAILABLE };
    }
    if (signatureValid !== true) {
      return { outcome: ANCHOR_OUTCOME.INVALID_SIGNATURE };
    }

    if (
      event.namespace !== namespace
      || event.shard_map_version !== shard_map_version
      || event.shard_id !== shard_id
    ) {
      return { outcome: ANCHOR_OUTCOME.INVALID_SIGNATURE };
    }

    const key = shardKey(request);
    const shard = shards.get(key);
    const currentHead = shard?.head ?? {
      epoch: 0,
      sequence: 0,
      event_hash: REPLAY_WITNESS_GENESIS_HASH
    };

    const activeEpoch = activeEpochs.get(namespace);
    if (event.sequence <= currentHead.sequence) {
      const existing = shard?.events.find(item => item.event.sequence === event.sequence);
      if (existing && existing.event_hash === event_hash) {
        return copyRecord(existing);
      }
      if (activeEpoch !== undefined && event.epoch !== activeEpoch) {
        return { outcome: ANCHOR_OUTCOME.CAS_MISMATCH };
      }
      return { outcome: ANCHOR_OUTCOME.FORK };
    }

    if (activeEpoch !== undefined && event.epoch !== activeEpoch) {
      return { outcome: ANCHOR_OUTCOME.CAS_MISMATCH };
    }

    if (event.sequence > currentHead.sequence + 1) {
      return { outcome: ANCHOR_OUTCOME.GAP };
    }

    if (!sameHead(currentHead, request.expected_head)) {
      return { outcome: ANCHOR_OUTCOME.CAS_MISMATCH };
    }

    const expectedEpoch = activeEpoch ?? (shard ? currentHead.epoch : currentHead.epoch + 1);
    if (
      event.epoch !== expectedEpoch
      || event.sequence !== currentHead.sequence + 1
      || event.previous_event_hash !== currentHead.event_hash
    ) {
      return { outcome: ANCHOR_OUTCOME.FORK };
    }

    const nextHead = {
      epoch: event.epoch,
      sequence: event.sequence,
      event_hash
    };
    const record = {
      outcome: ANCHOR_OUTCOME.ANCHORED,
      event,
      event_hash,
      signature: new Uint8Array(signature),
      attestation_ref: `memory-anchor:${event.sequence}:${event_hash}`,
      head: nextHead
    };

    const target = shard ?? {
      locator: { namespace, shard_map_version, shard_id },
      head: { ...currentHead },
      events: []
    };
    target.events.push(copyRecord(record));
    target.head = nextHead;
    if (!shard) shards.set(key, target);
    if (!activeEpochs.has(namespace)) activeEpochs.set(namespace, event.epoch);

    if (faults.dropAnchorResponseAfterCommit === true) {
      faults.dropAnchorResponseAfterCommit = false;
      const error = new Error("Anchor response was lost after the in-memory commit.");
      error.code = "ANCHOR_RESPONSE_LOST";
      throw error;
    }

    return copyRecord(record);
  }

  async function lookup({ namespace, shard_map_version, shard_id, sequence, event_hash }) {
    const shard = shards.get(shardKey({ namespace, shard_map_version, shard_id }));
    const record = shard?.events.find(item => item.event.sequence === sequence);
    if (!record) return { status: "ABSENT", record: null, attestation_ref: null };
    if (event_hash && record.event_hash !== event_hash) {
      return { status: "CONFLICT", record: null, attestation_ref: null };
    }
    return {
      status: "FOUND",
      record: copyRecord(record),
      attestation_ref: record.attestation_ref
    };
  }

  async function getHead(locator) {
    const shard = shards.get(shardKey(locator));
    return shard ? { ...shard.head } : {
      epoch: 0,
      sequence: 0,
      event_hash: REPLAY_WITNESS_GENESIS_HASH
    };
  }

  async function readEvents({ namespace, shard_map_version, shard_id, from_sequence = 1, limit = 100 }) {
    const shard = shards.get(shardKey({ namespace, shard_map_version, shard_id }));
    if (!shard) return [];
    return shard.events
      .filter(item => item.event.sequence >= from_sequence)
      .slice(0, limit)
      .map(copyRecord);
  }

  function transitionShardMapEpoch({ namespace, expected_epoch, next_epoch }) {
    const current = activeEpochs.get(namespace);
    if (!Number.isSafeInteger(expected_epoch) || !Number.isSafeInteger(next_epoch)
      || !Number.isSafeInteger(expected_epoch + 1) || next_epoch !== expected_epoch + 1
      || current !== expected_epoch) return false;
    activeEpochs.set(namespace, next_epoch);
    return true;
  }

  return Object.freeze({ append, lookup, getHead, readEvents, transitionShardMapEpoch });
}
