import { createHash } from "node:crypto";
import { hashReplayEvent } from "../../src/replay-receipt.js";
import {
  ANCHOR_APPEND_STATUS,
  ANCHOR_PROTOCOL_VERSION,
  FINALIZE_STATUS,
  OPERATION_STATUS,
  OPERATION_REQUEST_HASH_DOMAIN,
  REPLAY_REGISTRY_GENESIS_HASH,
  replayRegistryShardId,
  WITNESS_APPEND_STATUS
} from "../../src/replay-registry-protocol.js";

const HEX_256 = /^[0-9a-f]{64}$/;
const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;
const SHARD_ID = /^replay-registry-v1-shard-(0[0-9]|[12][0-9]|3[01])$/;
const REQUEST_KEYS = [
  "namespace", "shard_map_version", "shard_id", "epoch", "operation_id",
  "request_hash", "identity", "record_sha256", "expected_sequence",
  "expected_previous_event_hash"
];
const IDENTITY_KEYS = ["issuer", "workflow_identity", "repository_id", "run_id", "run_attempt"];
const ATTESTATION_KEYS = [
  "protocol_version", "namespace", "shard_map_version", "shard_id", "epoch",
  "sequence", "previous_event_hash", "event_hash", "anchor_reference"
];

export const TEST_FAULT_POINT = Object.freeze({
  WITNESS_BEFORE_APPEND: "witness.before_append",
  WITNESS_AFTER_APPEND: "witness.after_append",
  WITNESS_AFTER_FINALIZE: "witness.after_finalize",
  ANCHOR_BEFORE_APPEND: "anchor.before_append",
  ANCHOR_AFTER_APPEND: "anchor.after_append"
});

export class SimulatedAuthorityFailure extends Error {
  constructor(point, ambiguous = false) {
    super("Simulated authority failure: " + point);
    this.name = "SimulatedAuthorityFailure";
    this.point = point;
    this.ambiguous = ambiguous;
  }
}

function requireExactRecord(value, expectedKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError(label + " must be a plain object.");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expectedKeys.length ||
      keys.some(key => typeof key !== "string" || !expectedKeys.includes(key))) {
    throw new TypeError(label + " field set is invalid.");
  }
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError(label + " must contain enumerable data properties only.");
    }
  }
}

function validateRequest(request) {
  requireExactRecord(request, REQUEST_KEYS, "Witness append request");
  requireExactRecord(request.identity, IDENTITY_KEYS, "Workflow identity");
  if (typeof request.namespace !== "string" || !request.namespace ||
      request.shard_map_version !== "replay-registry-v1" ||
      typeof request.shard_id !== "string" || !SHARD_ID.test(request.shard_id) ||
      !Number.isSafeInteger(request.epoch) || request.epoch < 1 ||
      typeof request.operation_id !== "string" || !OPERATION_ID.test(request.operation_id) ||
      typeof request.request_hash !== "string" || !HEX_256.test(request.request_hash) ||
      typeof request.record_sha256 !== "string" || !HEX_256.test(request.record_sha256) ||
      !Number.isSafeInteger(request.expected_sequence) || request.expected_sequence < 0 ||
      typeof request.expected_previous_event_hash !== "string" || !HEX_256.test(request.expected_previous_event_hash)) {
    throw new TypeError("Witness append request contains invalid fields.");
  }
  if (typeof request.identity.issuer !== "string" || !request.identity.issuer ||
      typeof request.identity.workflow_identity !== "string" || !request.identity.workflow_identity ||
      !Number.isSafeInteger(request.identity.repository_id) || request.identity.repository_id < 1 ||
      !Number.isSafeInteger(request.identity.run_id) || request.identity.run_id < 1 ||
      !Number.isSafeInteger(request.identity.run_attempt) || request.identity.run_attempt < 1) {
    throw new TypeError("Workflow identity contains invalid fields.");
  }
  const expectedHash = createHash("sha256").update(JSON.stringify([
    OPERATION_REQUEST_HASH_DOMAIN,
    request.namespace, request.shard_map_version, request.shard_id, request.epoch,
    request.operation_id, request.identity.issuer, request.identity.workflow_identity,
    request.identity.repository_id, request.identity.run_id, request.identity.run_attempt,
    request.record_sha256
  ])).digest("hex");
  if (expectedHash !== request.request_hash) {
    throw new TypeError("request_hash does not match the canonical logical request.");
  }
}

function shardKey(scope) {
  return JSON.stringify([scope.namespace, scope.shard_map_version, scope.shard_id, scope.epoch]);
}
function operationKey(scope) {
  return JSON.stringify([scope.namespace, scope.operation_id]);
}
function identityKey(scope) {
  const identity = scope.identity;
  return JSON.stringify([
    scope.namespace, scope.shard_map_version, identity.issuer, identity.workflow_identity,
    identity.repository_id, identity.run_id, identity.run_attempt
  ]);
}
function clone(value) {
  return structuredClone(value);
}
function emptyHead(epoch) {
  return { sequence: 0, event_hash: REPLAY_REGISTRY_GENESIS_HASH, epoch };
}
function rangeEvents(events, range) {
  const from = Number.isSafeInteger(range.from_sequence) && range.from_sequence > 0 ? range.from_sequence : 1;
  const to = Number.isSafeInteger(range.to_sequence) && range.to_sequence >= from ? range.to_sequence : Number.MAX_SAFE_INTEGER;
  return clone(events.filter(item => item.event.sequence >= from && item.event.sequence <= to));
}
function makeAttestation(event, eventHash) {
  return {
    protocol_version: ANCHOR_PROTOCOL_VERSION,
    namespace: event.namespace,
    shard_map_version: event.shard_map_version,
    shard_id: event.shard_id,
    epoch: event.epoch,
    sequence: event.sequence,
    previous_event_hash: event.previous_event_hash,
    event_hash: eventHash,
    anchor_reference: "memory-anchor:v1:" + event.shard_id + ":" + event.epoch + ":" + event.sequence + ":" + eventHash
  };
}
function sameAttestation(left, right) {
  return ATTESTATION_KEYS.every(key => left[key] === right[key]);
}

class FaultInjectable {
  constructor() {
    this.faults = new Map();
  }
  injectFault(point, count = 1) {
    if (!Number.isSafeInteger(count) || count < 1) throw new TypeError("Fault count must be positive.");
    this.faults.set(point, (this.faults.get(point) || 0) + count);
  }
  trip(point, ambiguous) {
    const remaining = this.faults.get(point) || 0;
    if (remaining < 1) return;
    if (remaining === 1) this.faults.delete(point);
    else this.faults.set(point, remaining - 1);
    throw new SimulatedAuthorityFailure(point, ambiguous);
  }
}

export class InMemoryReplayWitness extends FaultInjectable {
  constructor({ signer_id = "test-authority", key_id = "test-key-v1" } = {}) {
    super();
    this.signer_id = signer_id;
    this.key_id = key_id;
    this.operations = new Map();
    this.identityBindings = new Map();
    this.heads = new Map();
    this.events = new Map();
  }

  async append(request) {
    validateRequest(request);
    const opKey = operationKey(request);
    const existing = this.operations.get(opKey);
    if (existing) {
      if (existing.request_hash !== request.request_hash) {
        return { status: WITNESS_APPEND_STATUS.OPERATION_CONFLICT };
      }
      return {
        status: existing.anchor_attestation ? WITNESS_APPEND_STATUS.ALREADY_COMMITTED : WITNESS_APPEND_STATUS.WITNESS_COMMITTED,
        envelope: clone(existing.envelope),
        request_hash: existing.request_hash,
        outcome: existing.outcome,
        anchor_attestation: existing.anchor_attestation ? clone(existing.anchor_attestation) : null,
        head: await this.getHead(request)
      };
    }

    const expectedShardId = await replayRegistryShardId(request.identity);
    if (request.shard_id !== expectedShardId) {
      return { status: WITNESS_APPEND_STATUS.SHARD_MISMATCH };
    }

    const key = shardKey(request);
    const observedHead = clone(this.heads.get(key) || emptyHead(request.epoch));
    if (request.expected_sequence !== observedHead.sequence ||
        request.expected_previous_event_hash !== observedHead.event_hash) {
      return { status: WITNESS_APPEND_STATUS.HEAD_MISMATCH, head: observedHead };
    }

    const idKey = identityKey(request);
    const priorDigest = this.identityBindings.get(idKey);
    const outcome = priorDigest === undefined
      ? "CONSUMED"
      : priorDigest === request.record_sha256 ? "REPLAY" : "IDENTITY_CONFLICT";
    const event = {
      schema_version: 1,
      namespace: request.namespace,
      shard_map_version: request.shard_map_version,
      shard_id: request.shard_id,
      epoch: request.epoch,
      sequence: observedHead.sequence + 1,
      previous_event_hash: observedHead.event_hash,
      operation_id: request.operation_id,
      identity: clone(request.identity),
      record_sha256: request.record_sha256,
      outcome,
      signer_id: this.signer_id,
      key_id: this.key_id
    };
    const eventHash = await hashReplayEvent(event);

    // Re-check after the asynchronous hash. Only the synchronous block below
    // may advance the head, so competing appends cannot allocate one sequence.
    const duplicateAfterHash = this.operations.get(opKey);
    if (duplicateAfterHash) {
      if (duplicateAfterHash.request_hash !== request.request_hash) {
        return { status: WITNESS_APPEND_STATUS.OPERATION_CONFLICT };
      }
      return {
        status: duplicateAfterHash.anchor_attestation ? WITNESS_APPEND_STATUS.ALREADY_COMMITTED : WITNESS_APPEND_STATUS.WITNESS_COMMITTED,
        envelope: clone(duplicateAfterHash.envelope),
        request_hash: duplicateAfterHash.request_hash,
        outcome: duplicateAfterHash.outcome,
        anchor_attestation: duplicateAfterHash.anchor_attestation ? clone(duplicateAfterHash.anchor_attestation) : null,
        head: await this.getHead(request)
      };
    }
    const currentHead = this.heads.get(key) || emptyHead(request.epoch);
    if (currentHead.sequence !== observedHead.sequence || currentHead.event_hash !== observedHead.event_hash) {
      return { status: WITNESS_APPEND_STATUS.HEAD_MISMATCH, head: clone(currentHead) };
    }
    this.trip(TEST_FAULT_POINT.WITNESS_BEFORE_APPEND, false);

    const envelope = { event, event_hash: eventHash, signature: "test-only:" + eventHash };
    const shardEvents = this.events.get(key) || [];
    shardEvents.push(clone(envelope));
    this.events.set(key, shardEvents);
    this.heads.set(key, { sequence: event.sequence, event_hash: eventHash, epoch: event.epoch });
    if (priorDigest === undefined) this.identityBindings.set(idKey, request.record_sha256);
    this.operations.set(opKey, {
      request_hash: request.request_hash,
      envelope: clone(envelope),
      outcome,
      anchor_attestation: null
    });
    this.trip(TEST_FAULT_POINT.WITNESS_AFTER_APPEND, true);
    return {
      status: WITNESS_APPEND_STATUS.WITNESS_COMMITTED,
      envelope: clone(envelope),
      request_hash: request.request_hash,
      outcome,
      anchor_attestation: null,
      head: clone(this.heads.get(key))
    };
  }

  async getHead(scope) {
    return clone(this.heads.get(shardKey(scope)) || emptyHead(scope.epoch));
  }

  async getOperation(scope) {
    const operation = this.operations.get(operationKey(scope));
    if (!operation) return { status: OPERATION_STATUS.NOT_FOUND };
    return {
      status: operation.anchor_attestation ? OPERATION_STATUS.COMMITTED : OPERATION_STATUS.WITNESS_COMMITTED,
      envelope: clone(operation.envelope),
      request_hash: operation.request_hash,
      outcome: operation.outcome,
      anchor_attestation: operation.anchor_attestation ? clone(operation.anchor_attestation) : null
    };
  }

  async getIdentityBinding(scope) {
    return this.identityBindings.get(identityKey(scope)) || null;
  }

  async finalize(request, attestation) {
    validateRequest(request);
    const operation = this.operations.get(operationKey(request));
    if (!operation) return { status: FINALIZE_STATUS.NOT_FOUND };
    if (operation.request_hash !== request.request_hash) {
      return { status: FINALIZE_STATUS.QUARANTINED };
    }
    requireExactRecord(attestation, ATTESTATION_KEYS, "Anchor attestation");
    const event = operation.envelope.event;
    const expected = makeAttestation(event, operation.envelope.event_hash);
    if (!sameAttestation(expected, attestation)) return { status: FINALIZE_STATUS.QUARANTINED };
    if (operation.anchor_attestation) {
      return sameAttestation(operation.anchor_attestation, attestation)
        ? { status: FINALIZE_STATUS.ALREADY_COMMITTED, envelope: clone(operation.envelope), request_hash: operation.request_hash, outcome: operation.outcome, anchor_attestation: clone(attestation) }
        : { status: FINALIZE_STATUS.QUARANTINED };
    }
    operation.anchor_attestation = clone(attestation);
    this.trip(TEST_FAULT_POINT.WITNESS_AFTER_FINALIZE, true);
    return {
      status: FINALIZE_STATUS.COMMITTED,
      envelope: clone(operation.envelope),
      request_hash: operation.request_hash,
      outcome: operation.outcome,
      anchor_attestation: clone(attestation)
    };
  }

  async readEvents(range) {
    return rangeEvents(this.events.get(shardKey(range)) || [], range);
  }
}

export class InMemoryReplayAnchor extends FaultInjectable {
  constructor({ signer_id = "test-authority", key_id = "test-key-v1" } = {}) {
    super();
    this.signer_id = signer_id;
    this.key_id = key_id;
    this.heads = new Map();
    this.events = new Map();
  }

  async append(envelope) {
    try {
      requireExactRecord(envelope, ["event", "event_hash", "signature"], "Replay event envelope");
      const calculatedHash = await hashReplayEvent(envelope.event);
      if (calculatedHash !== envelope.event_hash ||
          envelope.signature !== "test-only:" + calculatedHash ||
          envelope.event.signer_id !== this.signer_id ||
          envelope.event.key_id !== this.key_id ||
          await replayRegistryShardId(envelope.event.identity) !== envelope.event.shard_id) {
        return { status: ANCHOR_APPEND_STATUS.INVALID_EVENT };
      }
    } catch {
      return { status: ANCHOR_APPEND_STATUS.INVALID_EVENT };
    }

    const event = envelope.event;
    const key = shardKey(event);
    const currentHead = clone(this.heads.get(key) || emptyHead(event.epoch));
    const shardEvents = this.events.get(key) || [];
    if (event.sequence <= currentHead.sequence) {
      const prior = shardEvents.find(item => item.event.sequence === event.sequence);
      if (prior && prior.event_hash === envelope.event_hash) {
        return {
          status: ANCHOR_APPEND_STATUS.ALREADY_ANCHORED,
          attestation: makeAttestation(event, envelope.event_hash)
        };
      }
      return { status: ANCHOR_APPEND_STATUS.FORK };
    }
    if (event.sequence !== currentHead.sequence + 1 ||
        event.previous_event_hash !== currentHead.event_hash) {
      return { status: ANCHOR_APPEND_STATUS.HEAD_MISMATCH, head: currentHead };
    }

    this.trip(TEST_FAULT_POINT.ANCHOR_BEFORE_APPEND, false);
    shardEvents.push(clone(envelope));
    this.events.set(key, shardEvents);
    this.heads.set(key, { sequence: event.sequence, event_hash: envelope.event_hash, epoch: event.epoch });
    const attestation = makeAttestation(event, envelope.event_hash);
    this.trip(TEST_FAULT_POINT.ANCHOR_AFTER_APPEND, true);
    return { status: ANCHOR_APPEND_STATUS.ANCHORED, attestation };
  }

  async getCheckpoint(scope) {
    return clone(this.heads.get(shardKey(scope)) || emptyHead(scope.epoch));
  }

  async readEvents(range) {
    return rangeEvents(this.events.get(shardKey(range)) || [], range);
  }
}
