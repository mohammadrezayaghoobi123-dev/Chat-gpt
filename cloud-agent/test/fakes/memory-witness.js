import { canonicalizeJcs, computeReplayEventHash, REPLAY_EVENT_SCHEMA_VERSION } from "../../src/replay-receipt.js";
import {
  REPLAY_WITNESS_GENESIS_HASH,
  WITNESS_OUTCOME
} from "../../src/replay-witness-contract.js";

function shardKey({ namespace, shard_map_version, shard_id }) {
  return canonicalizeJcs({ namespace, shard_map_version, shard_id });
}

function operationKey({ namespace, shard_map_version, operation_id }) {
  return canonicalizeJcs({ namespace, shard_map_version, operation_id });
}

function identityKey({ namespace, shard_map_version, identity }) {
  return canonicalizeJcs({ namespace, shard_map_version, identity });
}

function sameHead(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  return left.epoch === right.epoch && left.sequence === right.sequence && left.event_hash === right.event_hash;
}

function copyReceipt(receipt) {
  return {
    outcome: receipt.outcome,
    event: { ...receipt.event, identity: { ...receipt.event.identity } },
    event_hash: receipt.event_hash,
    signature: new Uint8Array(receipt.signature)
  };
}

/**
 * Deterministic in-memory Witness fake for protocol tests only.
 *
 * @param {{ signer_id: string, key_id: string, signEvent: (event:Object,eventHash:string)=>Promise<Uint8Array>|Uint8Array, faults?:Object }} options
 */
export function createMemoryWitness({ signer_id, key_id, signEvent, faults = {} }) {
  if (typeof signEvent !== "function") {
    throw new TypeError("Memory Witness requires an injected test-only signEvent callback.");
  }
  if (typeof signer_id !== "string" || !signer_id || typeof key_id !== "string" || !key_id) {
    throw new TypeError("Memory Witness signer and key identifiers are required.");
  }

  const shards = new Map();
  const operations = new Map();
  const identities = new Map();

  async function append(request) {
    if (faults.witnessUnavailable === true) {
      return { outcome: WITNESS_OUTCOME.UNAVAILABLE };
    }

    const opKey = operationKey(request);
    const identityIndexKey = identityKey(request);
    const priorOperation = operations.get(opKey);
    if (priorOperation) {
      if (priorOperation.request_hash !== request.request_hash) {
        return { outcome: WITNESS_OUTCOME.OPERATION_CONFLICT };
      }
      return copyReceipt(priorOperation.receipt);
    }

    const key = shardKey(request);
    const currentShard = shards.get(key);
    const currentHead = currentShard?.head ?? {
      epoch: 0,
      sequence: 0,
      event_hash: REPLAY_WITNESS_GENESIS_HASH
    };
    const expectedEpoch = currentShard ? currentHead.epoch : currentHead.epoch + 1;
    if (!sameHead(currentHead, request.expected_head) || request.epoch !== expectedEpoch) {
      return { outcome: WITNESS_OUTCOME.CAS_MISMATCH };
    }

    const priorIdentity = identities.get(identityIndexKey);
    const outcome = !priorIdentity
      ? WITNESS_OUTCOME.CONSUMED
      : priorIdentity.record_sha256 === request.record_sha256
        ? WITNESS_OUTCOME.REPLAY
        : WITNESS_OUTCOME.IDENTITY_CONFLICT;

    const event = {
      schema_version: REPLAY_EVENT_SCHEMA_VERSION,
      namespace: request.namespace,
      shard_map_version: request.shard_map_version,
      shard_id: request.shard_id,
      epoch: request.epoch,
      sequence: currentHead.sequence + 1,
      previous_event_hash: currentHead.event_hash,
      operation_id: request.operation_id,
      identity: { ...request.identity },
      record_sha256: request.record_sha256,
      outcome,
      signer_id,
      key_id
    };
    Object.freeze(event.identity);
    Object.freeze(event);
    const eventHash = await computeReplayEventHash(event);
    const signature = await signEvent(event, eventHash);
    if (!(signature instanceof Uint8Array) || signature.byteLength !== 64) {
      throw new TypeError("Memory Witness signEvent callback must return 64 signature bytes.");
    }

    // The signer callback may await. Re-check the CAS head before committing.
    const latestShard = shards.get(key);
    const latestHead = latestShard?.head ?? {
      epoch: 0,
      sequence: 0,
      event_hash: REPLAY_WITNESS_GENESIS_HASH
    };
    const latestExpectedEpoch = latestShard ? latestHead.epoch : latestHead.epoch + 1;
    if (!sameHead(latestHead, request.expected_head) || request.epoch !== latestExpectedEpoch) {
      return { outcome: WITNESS_OUTCOME.CAS_MISMATCH };
    }

    const shard = latestShard ?? {
      locator: {
        namespace: request.namespace,
        shard_map_version: request.shard_map_version,
        shard_id: request.shard_id
      },
      head: { ...latestHead, epoch: request.epoch },
      events: []
    };
    if (!latestShard) shards.set(key, shard);

    const receipt = { outcome, event, event_hash: eventHash, signature: new Uint8Array(signature) };
    shard.events.push(copyReceipt(receipt));
    shard.head = { epoch: request.epoch, sequence: event.sequence, event_hash: eventHash };
    operations.set(opKey, { request_hash: request.request_hash, receipt: copyReceipt(receipt) });
    if (!priorIdentity) {
      identities.set(identityIndexKey, {
        record_sha256: request.record_sha256,
        first_operation_id: request.operation_id
      });
    }
    if (faults.dropWitnessResponseAfterCommit === true) {
      faults.dropWitnessResponseAfterCommit = false;
      const error = new Error("Witness response was lost after the in-memory commit.");
      error.code = "WITNESS_RESPONSE_LOST";
      throw error;
    }
    return copyReceipt(receipt);
  }

  async function getHead(locator) {
    const shard = shards.get(shardKey(locator));
    if (!shard) {
      return { epoch: 0, sequence: 0, event_hash: REPLAY_WITNESS_GENESIS_HASH };
    }
    return { ...shard.head };
  }

  async function lookup({ namespace, shard_map_version, operation_id, identity }) {
    const operation = operations.get(operationKey({ namespace, shard_map_version, operation_id }));
    const identityBinding = identities.get(identityKey({ namespace, shard_map_version, identity }));
    return {
      operation_status: operation ? "FOUND" : "ABSENT",
      identity_status: identityBinding ? "BOUND" : "ABSENT",
      receipt: operation ? copyReceipt(operation.receipt) : null,
      identity_binding: identityBinding ? { ...identityBinding } : null
    };
  }

  async function readEvents({ namespace, shard_map_version, shard_id, from_sequence = 1, limit = 100 }) {
    const shard = shards.get(shardKey({ namespace, shard_map_version, shard_id }));
    if (!shard) return [];
    return shard.events
      .filter(item => item.event.sequence >= from_sequence)
      .slice(0, limit)
      .map(copyReceipt);
  }

  return Object.freeze({ append, lookup, getHead, readEvents });
}
