export const WITNESS_OUTCOME = Object.freeze({
  CONSUMED: "CONSUMED",
  REPLAY: "REPLAY",
  IDENTITY_CONFLICT: "IDENTITY_CONFLICT",
  OPERATION_CONFLICT: "OPERATION_CONFLICT",
  CAS_MISMATCH: "CAS_MISMATCH",
  UNAVAILABLE: "UNAVAILABLE"
});

export const REPLAY_WITNESS_GENESIS_HASH = "0".repeat(64);

/**
 * @typedef {{ epoch: number, sequence: number, event_hash: string }} ReplayWitnessHead
 */

/**
 * @typedef {Object} ReplayWitnessAppendRequest
 * @property {string} namespace
 * @property {string} shard_map_version
 * @property {string} shard_id
 * @property {number} epoch
 * @property {string} operation_id
 * @property {string} request_hash
 * @property {{ issuer: string, workflow_identity: string, repository_id: number, run_id: number, run_attempt: number }} identity
 * @property {string} record_sha256
 * @property {ReplayWitnessHead} expected_head
 */

/**
 * @typedef {Object} ReplayWitnessReceipt
 * @property {string} outcome
 * @property {Object} event
 * @property {string} event_hash
 * @property {Uint8Array} signature
 */

/**
 * Provider-neutral Witness port. Implementations must make operation-ID
 * idempotency, identity uniqueness, event append, and per-shard CAS atomic.
 *
 * @typedef {Object} ReplayWitnessPort
 * @property {(request: ReplayWitnessAppendRequest) => Promise<ReplayWitnessReceipt|{outcome:string}>} append
 * @property {(query: Object) => Promise<Object>} lookup
 * @property {(query: {namespace:string,identity:Object}) => Promise<Object>} lookupIdentity
 * @property {(shard: Object) => Promise<ReplayWitnessHead>} getHead
 * @property {(range: Object) => Promise<Array<ReplayWitnessReceipt>>} readEvents
 */

export const ANCHOR_OUTCOME = Object.freeze({
  ANCHORED: "ANCHORED",
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
  CAS_MISMATCH: "CAS_MISMATCH",
  GAP: "GAP",
  FORK: "FORK",
  UNAVAILABLE: "UNAVAILABLE"
});

/**
 * @typedef {Object} ReplayAnchorAppendRequest
 * @property {string} namespace
 * @property {string} shard_map_version
 * @property {string} shard_id
 * @property {number} epoch
 * @property {Object} event
 * @property {string} event_hash
 * @property {Uint8Array} signature
 * @property {ReplayWitnessHead} expected_head
 */

/**
 * @typedef {Object} ReplayAnchorPort
 * @property {(request: ReplayAnchorAppendRequest) => Promise<Object>} append
 * @property {(query: Object) => Promise<Object>} lookup
 * @property {(shard: Object) => Promise<ReplayWitnessHead>} getHead
 * @property {(range: Object) => Promise<Array<Object>>} readEvents
 */
