/**
 * Replay Registry Witness/Anchor protocol v1. Wire statuses and JSDoc interfaces only.
 *
 * @typedef {Object} WitnessAppendRequest
 * @property {string} namespace
 * @property {string} shard_map_version
 * @property {string} shard_id
 * @property {number} epoch
 * @property {string} operation_id
 * @property {string} request_hash
 * @property {{issuer:string,workflow_identity:string,repository_id:number,run_id:number,run_attempt:number}} identity
 * @property {string} record_sha256
 * @property {number} expected_sequence
 * @property {string} expected_previous_event_hash
 * @typedef {Object} WitnessHead
 * @property {number} sequence
 * @property {string} event_hash
 * @property {number} epoch
 * @typedef {Object} ReplayEventEnvelope
 * @property {Object} event
 * @property {string} event_hash
 * @property {string} signature
 * @typedef {Object} AnchorAttestation
 * @property {string} protocol_version
 * @property {string} namespace
 * @property {string} shard_map_version
 * @property {string} shard_id
 * @property {number} epoch
 * @property {number} sequence
 * @property {string} previous_event_hash
 * @property {string} event_hash
 * @property {string} anchor_reference
 * @typedef {Object} ReplayRegistryWitness
 * @property {(request:WitnessAppendRequest)=>Promise<Object>} append
 * @property {(scope:Object)=>Promise<WitnessHead>} getHead
 * @property {(scope:Object)=>Promise<Object>} getOperation
 * @property {(request:WitnessAppendRequest,attestation:AnchorAttestation)=>Promise<Object>} finalize
 * @property {(range:Object)=>Promise<ReplayEventEnvelope[]>} readEvents
 * @typedef {Object} ReplayRegistryAnchor
 * @property {(envelope:ReplayEventEnvelope)=>Promise<Object>} append
 * @property {(scope:Object)=>Promise<WitnessHead>} getCheckpoint
 * @property {(range:Object)=>Promise<ReplayEventEnvelope[]>} readEvents
 */
export const WITNESS_PROTOCOL_VERSION = "master-brain-replay-witness/v1";
export const ANCHOR_PROTOCOL_VERSION = "master-brain-replay-anchor/v1";
export const REPLAY_REGISTRY_GENESIS_HASH = "0".repeat(64);
export const BUSINESS_OUTCOME = Object.freeze({ CONSUMED: "CONSUMED", REPLAY: "REPLAY", IDENTITY_CONFLICT: "IDENTITY_CONFLICT" });
export const WITNESS_APPEND_STATUS = Object.freeze({
  WITNESS_COMMITTED: "WITNESS_COMMITTED", ALREADY_COMMITTED: "ALREADY_COMMITTED",
  HEAD_MISMATCH: "HEAD_MISMATCH", SHARD_MISMATCH: "SHARD_MISMATCH", OPERATION_CONFLICT: "OPERATION_CONFLICT",
  UNAVAILABLE: "UNAVAILABLE", AMBIGUOUS: "AMBIGUOUS"
});
export const ANCHOR_APPEND_STATUS = Object.freeze({
  ANCHORED: "ANCHORED", ALREADY_ANCHORED: "ALREADY_ANCHORED",
  HEAD_MISMATCH: "HEAD_MISMATCH", FORK: "FORK", INVALID_EVENT: "INVALID_EVENT",
  UNAVAILABLE: "UNAVAILABLE", AMBIGUOUS: "AMBIGUOUS"
});
export const OPERATION_STATUS = Object.freeze({
  NOT_FOUND: "NOT_FOUND", WITNESS_COMMITTED: "WITNESS_COMMITTED",
  COMMITTED: "COMMITTED", RECOVERY_REQUIRED: "RECOVERY_REQUIRED", QUARANTINED: "QUARANTINED"
});
export const FINALIZE_STATUS = Object.freeze({
  COMMITTED: "COMMITTED", ALREADY_COMMITTED: "ALREADY_COMMITTED",
  NOT_FOUND: "NOT_FOUND", RECOVERY_REQUIRED: "RECOVERY_REQUIRED", QUARANTINED: "QUARANTINED"
});

/**
 * Computes the immutable v1 shard assignment for a workflow identity.
 * This placeholder is intentionally RED until the implementation commit.
 * @param {{issuer:string,workflow_identity:string,repository_id:number,run_id:number,run_attempt:number}} identity
 * @returns {Promise<string>}
 */
export async function replayRegistryShardId(identity) {
  return "NOT_IMPLEMENTED";
}
