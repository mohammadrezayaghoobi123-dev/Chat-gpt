import { hashReplayEvent } from "./replay-receipt.js";

const ZERO_HASH = "0".repeat(64);
const WITNESS_METHODS = ["append", "getByOperationId", "getHead"];
const ANCHOR_METHODS = ["append", "getByEventHash", "getHead", "listEvents"];

function protocolError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function withAsyncLock(locks, key, work) {
  const previous = locks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  locks.set(key, gate);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === gate) locks.delete(key);
  }
}

function requireAdapter(adapter, methods, label) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError(label + " adapter is required.");
  }
  for (const method of methods) {
    if (typeof adapter[method] !== "function") {
      throw new TypeError(label + " adapter method " + method + " is required.");
    }
  }
}

function identityKey(event) {
  return JSON.stringify([
    event.namespace,
    event.shard_map_version,
    event.shard_id,
    event.identity.issuer,
    event.identity.workflow_identity,
    event.identity.repository_id,
    event.identity.run_id,
    event.identity.run_attempt
  ]);
}

function logicalRequest(event) {
  return JSON.stringify([
    "master-brain-replay-operation-v1",
    event.schema_version,
    event.namespace,
    event.shard_map_version,
    event.shard_id,
    event.epoch,
    event.operation_id,
    event.identity.issuer,
    event.identity.workflow_identity,
    event.identity.repository_id,
    event.identity.run_id,
    event.identity.run_attempt,
    event.record_sha256,
    event.signer_id,
    event.key_id
  ]);
}

async function finalize(eventEnvelope, anchor, verifyEventEnvelope, verifyAnchorAttestation) {
  if (!await verifyEventEnvelope(eventEnvelope)) {
    throw protocolError("INVALID_EVENT_SIGNATURE", "Witness event signature is invalid.");
  }
  const anchored = await anchor.append({ envelope: eventEnvelope });
  if (!anchored || anchored.status !== "ANCHORED" || !anchored.attestation ||
      !await verifyAnchorAttestation(anchored.attestation, eventEnvelope)) {
    throw protocolError("INVALID_ANCHOR_ATTESTATION", "Anchor attestation is missing or invalid.");
  }
  return {
    status: "COMMITTED",
    outcome: eventEnvelope.event.outcome,
    envelope: eventEnvelope,
    anchor_attestation: anchored.attestation
  };
}

export function createReplayAuthorityProtocol({
  witness,
  anchor,
  verifyEventEnvelope,
  verifyAnchorAttestation
} = {}) {
  requireAdapter(witness, WITNESS_METHODS, "Witness");
  requireAdapter(anchor, ANCHOR_METHODS, "Anchor");
  if (typeof verifyEventEnvelope !== "function") {
    throw new TypeError("verifyEventEnvelope callback is required.");
  }
  if (typeof verifyAnchorAttestation !== "function") {
    throw new TypeError("verifyAnchorAttestation callback is required.");
  }

  return Object.freeze({
    async append(event, { expectedHead } = {}) {
      const requestHash = await hashLogicalRequest(event);
      const result = await witness.append({
        event,
        request_hash: requestHash,
        expected_head: expectedHead ?? await witness.getHead(event)
      });
      if (!result || typeof result.status !== "string") {
        throw protocolError("INVALID_WITNESS_RESPONSE", "Witness response is malformed.");
      }
      if (result.status === "HEAD_CONFLICT") return result;
      if (result.status === "OPERATION_ID_CONFLICT") {
        throw protocolError("OPERATION_ID_CONFLICT", "Operation ID is already bound to another request.");
      }
      if (result.status === "UNAVAILABLE") {
        throw protocolError("WITNESS_UNAVAILABLE", "Witness is unavailable.");
      }
      if (result.status !== "COMMITTED" || !result.envelope) {
        throw protocolError("INVALID_WITNESS_RESPONSE", "Witness did not return a committed event.");
      }
      if (!result.envelope.event ||
          result.envelope.event.operation_id !== event.operation_id ||
          logicalRequest(result.envelope.event) !== logicalRequest(event)) {
        throw protocolError("WITNESS_REQUEST_MISMATCH", "Witness returned an event for a different logical request.");
      }
      if (result.envelope.event_hash !== await hashReplayEvent(result.envelope.event)) {
        throw protocolError("INVALID_EVENT_HASH", "Witness event hash does not match the canonical event.");
      }
      return finalize(result.envelope, anchor, verifyEventEnvelope, verifyAnchorAttestation);
    },

    async recover(operationId) {
      const found = await witness.getByOperationId(operationId);
      if (!found || found.status === "UNAVAILABLE") {
        throw protocolError("WITNESS_UNAVAILABLE", "Witness operation lookup is unavailable.");
      }
      if (found.status === "NOT_FOUND") {
        throw protocolError("OPERATION_NOT_FOUND", "No committed Witness operation exists.");
      }
      if (found.status !== "FOUND" || !found.envelope || !found.request_hash ||
          !found.envelope.event || found.envelope.event.operation_id !== operationId ||
          await hashLogicalRequest(found.envelope.event) !== found.request_hash) {
        throw protocolError("INVALID_WITNESS_RESPONSE", "Witness operation lookup is malformed or inconsistent.");
      }
      if (found.envelope.event_hash !== await hashReplayEvent(found.envelope.event)) {
        throw protocolError("INVALID_EVENT_HASH", "Recovered Witness event hash does not match the canonical event.");
      }
      const existing = await anchor.getByEventHash(found.envelope.event_hash);
      if (existing?.status === "ANCHORED" && existing.attestation &&
          await verifyEventEnvelope(found.envelope) &&
          await verifyAnchorAttestation(existing.attestation, found.envelope)) {
        return {
          status: "COMMITTED",
          outcome: found.envelope.event.outcome,
          envelope: found.envelope,
          anchor_attestation: existing.attestation
        };
      }
      return finalize(found.envelope, anchor, verifyEventEnvelope, verifyAnchorAttestation);
    }
  });
}

async function hashLogicalRequest(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new TypeError("Replay operation event is required.");
  }
  await hashReplayEvent(event);
  const bytes = new TextEncoder().encode(logicalRequest(event));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Deterministic in-memory test doubles only. They are not durable, trusted,
 * networked, cryptographically authoritative, or suitable for production.
 */
export function createInMemoryReplayAuthorities(options = {}) {
  const witnessEvents = new Map();
  const operations = new Map();
  const identities = new Map();
  const shardHeads = new Map();
  const witnessShardLocks = new Map();
  const witnessOperationLocks = new Map();
  const anchoredEvents = new Map();
  const anchorHeads = new Map();
  const anchorShardLocks = new Map();
  let witnessAckLost = false;
  let anchorAckLost = false;

  const shardKey = event => JSON.stringify([
    event.namespace, event.shard_map_version, event.shard_id, event.epoch
  ]);
  const initialHead = event => ({
    epoch: event.epoch,
    sequence: 0,
    event_hash: ZERO_HASH
  });

  const witness = {
    async getHead(event) {
      return { ...(shardHeads.get(shardKey(event)) ?? initialHead(event)) };
    },

    async getByOperationId(operationId) {
      const record = operations.get(operationId);
      return record
        ? { status: "FOUND", envelope: record.envelope, request_hash: record.request_hash }
        : { status: "NOT_FOUND" };
    },

    async append(args) {
      const { event } = args;
      const shard = shardKey(event);
      return withAsyncLock(witnessOperationLocks, event.operation_id, () =>
        withAsyncLock(witnessShardLocks, shard, async () => {
      const { request_hash, expected_head } = args;
      if (options.witnessAvailable === false) return { status: "UNAVAILABLE" };
      const prior = operations.get(event.operation_id);
      if (prior) {
        if (prior.request_hash !== request_hash) return { status: "OPERATION_ID_CONFLICT" };
        return { status: "COMMITTED", envelope: prior.envelope, duplicate: true };
      }

      const key = shardKey(event);
      const currentHead = shardHeads.get(key) ?? initialHead(event);
      const expected = expected_head ?? currentHead;
      if (expected.epoch !== currentHead.epoch ||
          expected.sequence !== currentHead.sequence ||
          expected.event_hash !== currentHead.event_hash) {
        return { status: "HEAD_CONFLICT", head: { ...currentHead } };
      }

      const identity = identityKey(event);
      const firstDigest = identities.get(identity);
      const outcome = firstDigest === undefined
        ? "CONSUMED"
        : firstDigest === event.record_sha256 ? "REPLAY" : "IDENTITY_CONFLICT";
      const committedEvent = {
        ...event,
        sequence: currentHead.sequence + 1,
        previous_event_hash: currentHead.event_hash,
        outcome
      };
      const eventHash = await hashReplayEvent(committedEvent);
      const signed = options.signEvent
        ? await options.signEvent({ event: committedEvent, event_hash: eventHash })
        : { event: committedEvent, event_hash: eventHash, signature: "test-only" };
      if (!signed || signed.event_hash !== eventHash || !signed.event) {
        throw protocolError("INVALID_TEST_SIGNER", "Test signer returned an invalid envelope.");
      }
      const envelope = signed;
      const nextHead = {
        epoch: committedEvent.epoch,
        sequence: committedEvent.sequence,
        event_hash: eventHash
      };
      const record = { envelope, request_hash };
      operations.set(event.operation_id, record);
      witnessEvents.set(eventHash, envelope);
      shardHeads.set(key, nextHead);
      if (firstDigest === undefined) identities.set(identity, event.record_sha256);

      if (options.loseFirstWitnessAck && !witnessAckLost) {
        witnessAckLost = true;
        throw protocolError("WITNESS_ACK_UNKNOWN", "Injected lost Witness acknowledgment.");
      }
      return { status: "COMMITTED", envelope, head: { ...nextHead } };
        })
      );
    },

    inspect() {
      return [...witnessEvents.values()];
    }
  };

  const anchor = {
    async getHead(event) {
      return { ...(anchorHeads.get(shardKey(event)) ?? initialHead(event)) };
    },

    async getByEventHash(eventHash) {
      const record = anchoredEvents.get(eventHash);
      return record
        ? { status: "ANCHORED", attestation: record.attestation }
        : { status: "NOT_FOUND" };
    },

    async listEvents(event) {
      const key = shardKey(event);
      return [...anchoredEvents.values()]
        .filter(record => shardKey(record.envelope.event) === key)
        .map(record => record.envelope);
    },

    async append({ envelope }) {
      const key = shardKey(envelope.event);
      return withAsyncLock(anchorShardLocks, key, async () => {
      if (options.anchorAvailable === false) {
        throw protocolError("ANCHOR_UNAVAILABLE", "Injected Anchor outage.");
      }
      const eventHash = envelope.event_hash;
      const prior = anchoredEvents.get(eventHash);
      if (prior) return { status: "ANCHORED", attestation: prior.attestation };

      const event = envelope.event;
      const key = shardKey(event);
      const currentHead = anchorHeads.get(key) ?? initialHead(event);
      if (event.sequence !== currentHead.sequence + 1 ||
          event.previous_event_hash !== currentHead.event_hash) {
        throw protocolError("ANCHOR_HEAD_CONFLICT", "Anchor event is not contiguous with its current head.");
      }
      const attestation = {
        valid: options.invalidAnchorAttestation !== true,
        namespace: event.namespace,
        shard_map_version: event.shard_map_version,
        shard_id: event.shard_id,
        epoch: event.epoch,
        sequence: event.sequence,
        previous_event_hash: event.previous_event_hash,
        event_hash: options.wrongAnchorEventHash ? ZERO_HASH : eventHash
      };
      anchoredEvents.set(eventHash, { envelope, attestation });
      anchorHeads.set(key, {
        epoch: event.epoch,
        sequence: event.sequence,
        event_hash: eventHash
      });
      if (options.loseFirstAnchorAck && !anchorAckLost) {
        anchorAckLost = true;
        throw protocolError("ANCHOR_ACK_UNKNOWN", "Injected lost Anchor acknowledgment.");
      }
      return { status: "ANCHORED", attestation };
      });
    },

    inspect() {
      return [...anchoredEvents.values()].map(record => record.envelope);
    }
  };

  return { witness, anchor };
}
