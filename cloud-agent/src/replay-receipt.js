export const REPLAY_EVENT_SCHEMA_VERSION = "master-brain-replay-event/v1";
export const REPLAY_EVENT_HASH_DOMAIN = "MASTER_BRAIN_REPLAY_EVENT_V1\\0";
export const REPLAY_EVENT_SIGNATURE_DOMAIN = "MASTER_BRAIN_REPLAY_EVENT_SIGNATURE_V1\\0";

export function canonicalizeJcs(_value) {
  throw new Error("Not implemented");
}

export async function computeReplayEventHash(_event) {
  throw new Error("Not implemented");
}

export async function verifyReplayEventSignature(_event, _signature, _publicKey) {
  throw new Error("Not implemented");
}
