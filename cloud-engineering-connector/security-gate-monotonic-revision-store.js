/**
 * Provider-neutral MBREG1 monotonic revision-store boundary.
 *
 * The backend MUST implement acceptRevision atomically and durably. This
 * module validates the request/result contract; it cannot make a non-atomic
 * backend safe. Storage errors MUST propagate (fail closed).
 *
 * Required outcomes: ACCEPTED, IDEMPOTENT, ROLLBACK_REJECTED,
 * EQUIVOCATION_REJECTED.
 */
const DIGEST = /^[0-9a-f]{64}$/;
const OUTCOMES = new Set([
  "ACCEPTED",
  "IDEMPOTENT",
  "ROLLBACK_REJECTED",
  "EQUIVOCATION_REJECTED",
]);
const AUTHORIZING_OUTCOMES = new Set(["ACCEPTED", "IDEMPOTENT"]);

export class MonotonicRevisionRejectedError extends Error {
  constructor(outcome) {
    super(`monotonic revision rejected: ${outcome}`);
    this.name = "MonotonicRevisionRejectedError";
    this.outcome = outcome;
  }
}

export async function acceptMonotonicRevision(store, registryScope, revision, payloadDigest) {
  if (!store || typeof store.acceptRevision !== "function") {
    throw new TypeError("monotonic revision store must implement acceptRevision.");
  }
  if (!registryScope || typeof registryScope.registryId !== "string" || !registryScope.registryId ||
      registryScope.registryId.trim() !== registryScope.registryId || registryScope.registryId.length > 256 ||
      typeof registryScope.trustDomain !== "string" || !registryScope.trustDomain ||
      registryScope.trustDomain.trim() !== registryScope.trustDomain || registryScope.trustDomain.length > 256) {
    throw new TypeError("trusted registry scope requires registryId and trustDomain.");
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new TypeError("revision must be a positive safe integer.");
  }
  if (typeof payloadDigest !== "string" || !DIGEST.test(payloadDigest)) {
    throw new TypeError("payloadDigest must be a lowercase SHA-256 hex digest.");
  }

  // Atomic compare-and-advance is the backend's responsibility. Never split
  // this into read-then-write operations at the adapter boundary.
  const result = await store.acceptRevision({
    registryId: registryScope.registryId,
    trustDomain: registryScope.trustDomain,
    revision,
    payloadDigest,
  });
  const outcome = result?.outcome;
  if (!OUTCOMES.has(outcome)) {
    throw new TypeError("monotonic revision store returned an invalid outcome.");
  }
  if (!AUTHORIZING_OUTCOMES.has(outcome)) {
    throw new MonotonicRevisionRejectedError(outcome);
  }
  return Object.freeze({ outcome, registryId: registryScope.registryId,
    trustDomain: registryScope.trustDomain, revision, payloadDigest });
}
