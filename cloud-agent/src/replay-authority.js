export const AUTHORITY_ERROR_CODES = Object.freeze({
  INVALID_ADAPTER: "INVALID_ADAPTER",
  INVALID_REQUEST: "INVALID_REQUEST",
  UNAVAILABLE: "AUTHORITY_UNAVAILABLE",
  NOT_FOUND: "AUTHORITY_NOT_FOUND",
  OPERATION_ID_CONFLICT: "OPERATION_ID_CONFLICT",
  IDENTITY_CONFLICT: "IDENTITY_CONFLICT",
  STALE_HEAD: "STALE_HEAD",
  ACKNOWLEDGEMENT_LOST: "ACKNOWLEDGEMENT_LOST",
  ANCHOR_FORK: "ANCHOR_FORK",
  ANCHOR_SEQUENCE_GAP: "ANCHOR_SEQUENCE_GAP",
  ANCHOR_PREVIOUS_HASH_MISMATCH: "ANCHOR_PREVIOUS_HASH_MISMATCH",
  QUARANTINED: "QUARANTINED"
});

const WITNESS_METHODS = Object.freeze([
  "append",
  "lookupByOperation",
  "lookupIdentity",
  "getHead",
  "readEvents"
]);
const ANCHOR_METHODS = Object.freeze([
  "append",
  "lookupEvent",
  "getHead",
  "readEvents"
]);

export class ReplayAuthorityError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "ReplayAuthorityError";
    this.code = code;
    this.retryable = options.retryable === true;
  }
}

function assertAdapter(authority, role, methods) {
  if (!authority || typeof authority !== "object" ||
      methods.some(method => typeof authority[method] !== "function")) {
    throw new ReplayAuthorityError(
      AUTHORITY_ERROR_CODES.INVALID_ADAPTER,
      role + " authority does not implement the required protocol."
    );
  }
  return authority;
}

export function assertWitnessAuthority(authority) {
  return assertAdapter(authority, "Witness", WITNESS_METHODS);
}

export function assertAnchorAuthority(authority) {
  return assertAdapter(authority, "Anchor", ANCHOR_METHODS);
}
