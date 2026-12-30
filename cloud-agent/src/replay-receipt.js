export function canonicalizeReplayEvent(_event) {
  throw new Error("Replay receipt canonicalization is not implemented.");
}

export async function hashReplayEvent(_event) {
  throw new Error("Replay receipt hashing is not implemented.");
}

export async function verifyReplayEventEnvelope(_envelope, _trustedKey) {
  return false;
}
