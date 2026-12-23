/**
 * MBREG1 primary-plus-independent-witness transaction orchestration.
 *
 * Durability, linearizability and transaction uniqueness are contracts of the
 * injected stores. This module deliberately does not pretend to provide them.
 * Authorization is returned only after a verified witness checkpoint and a
 * durable journal transition to BOTH_COMMITTED.
 */
const DIGEST = /^[0-9a-f]{64}$/;
function isWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const SCOPE_TEXT = value =>
  typeof value === "string" && value.length > 0 &&
  value.length <= 256 && value.trim() === value && isWellFormedUnicode(value);

export function canonicalTransactionJson(value) {
  if (value === null) return "null";
  if (typeof value === "string") {
    if (!isWellFormedUnicode(value)) {
      throw new TypeError("canonical JSON strings must contain valid Unicode scalar values.");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("transaction numbers must be safe integers.");
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalTransactionJson).join(",") + "]";
  }
  if (value && typeof value === "object" &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    // JCS orders property names by UTF-16 code units; JS relational comparison is deterministic here.
    const keys = Object.keys(value);
    if (keys.some(key => !isWellFormedUnicode(key))) {
      throw new TypeError("canonical JSON keys must contain valid Unicode scalar values.");
    }
    return "{" + keys.sort((left, right) => left < right ? -1 : left > right ? 1 : 0).map(key =>
      JSON.stringify(key) + ":" + canonicalTransactionJson(value[key])
    ).join(",") + "}";
  }
  throw new TypeError("transaction contains an unsupported canonical JSON value.");
}

export async function deriveRequestId(candidate) {
  const tuple = {
    protocol: candidate.protocol,
    registryId: candidate.registryId,
    trustDomain: candidate.trustDomain,
    revision: candidate.revision,
    payloadDigest: candidate.payloadDigest,
    predecessorCheckpointDigest: candidate.predecessorCheckpointDigest,
    predecessorWitnessSequence: candidate.predecessorWitnessSequence,
    rootKeyId: candidate.rootKeyId,
    policyId: candidate.policyId,
  };
  const bytes = new TextEncoder().encode(canonicalTransactionJson(tuple));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  return "mbreg1-" + hex;
}

async function validateCandidate(candidate) {
  if (!candidate || candidate.protocol !== "MBREG1") {
    throw new TypeError("candidate protocol must be MBREG1.");
  }
  if (!SCOPE_TEXT(candidate.registryId) || !SCOPE_TEXT(candidate.trustDomain)) {
    throw new TypeError("candidate requires trusted registryId and trustDomain.");
  }
  if (!Number.isSafeInteger(candidate.revision) || candidate.revision < 1) {
    throw new TypeError("candidate revision must be a positive safe integer.");
  }
  if (typeof candidate.payloadDigest !== "string" || !DIGEST.test(candidate.payloadDigest)) {
    throw new TypeError("candidate payloadDigest must be lowercase SHA-256 hex.");
  }
  if (!SCOPE_TEXT(candidate.requestId) || !SCOPE_TEXT(candidate.rootKeyId) ||
      !SCOPE_TEXT(candidate.policyId)) {
    throw new TypeError("candidate requires requestId, rootKeyId and policyId.");
  }
  if (candidate.predecessorCheckpointDigest !== null &&
      (typeof candidate.predecessorCheckpointDigest !== "string" ||
       !DIGEST.test(candidate.predecessorCheckpointDigest))) {
    throw new TypeError("predecessorCheckpointDigest must be null or lowercase SHA-256 hex.");
  }
  if (!Number.isSafeInteger(candidate.predecessorWitnessSequence) ||
      candidate.predecessorWitnessSequence < 0) {
    throw new TypeError("predecessorWitnessSequence must be a non-negative safe integer.");
  }
  if (candidate.requestId !== await deriveRequestId(candidate)) {
    throw new TypeError("candidate requestId must be derived from the canonical transaction tuple.");
  }
  return Object.freeze({
    protocol: candidate.protocol,
    registryId: candidate.registryId,
    trustDomain: candidate.trustDomain,
    revision: candidate.revision,
    payloadDigest: candidate.payloadDigest,
    requestId: candidate.requestId,
    predecessorCheckpointDigest: candidate.predecessorCheckpointDigest,
    predecessorWitnessSequence: candidate.predecessorWitnessSequence,
    rootKeyId: candidate.rootKeyId,
    policyId: candidate.policyId,
  });
}

function requireMethod(value, method, label) {
  if (!value || typeof value[method] !== "function") {
    throw new TypeError(`${label} must implement ${method}().`);
  }
}

function assertAuthorizingPrimary(result) {
  const outcome = result?.outcome;
  if (outcome !== "ACCEPTED" && outcome !== "IDEMPOTENT") {
    throw new Error(`primary revision was not accepted: ${String(outcome)}.`);
  }
}

function assertWitnessOutcome(result) {
  if (result?.outcome !== "ADVANCED" && result?.outcome !== "IDEMPOTENT") {
    throw new Error(`witness revision was not accepted: ${String(result?.outcome)}.`);
  }
  const checkpoint = result.checkpoint;
  if (!checkpoint || !Number.isSafeInteger(checkpoint.sequence) ||
      checkpoint.sequence < 1 || typeof checkpoint.digest !== "string" ||
      !DIGEST.test(checkpoint.digest)) {
    throw new TypeError("witness returned a malformed checkpoint.");
  }
  return checkpoint;
}

/**
 * Journal contract:
 * - begin(request) atomically creates or retrieves the exact request record.
 * - markPrimaryCommitted(request) durably records the primary outcome.
 * - markWitnessPending(request) durably records unresolved witness state.
 * - markBothCommitted(request, checkpoint) atomically finalizes the exact tuple.
 * Each method must reject requestId reuse with different candidate bytes.
 */
export async function commitMonotonicRevisionWithWitness({
  candidate: input,
  primaryStore,
  witness,
  journal,
  verifyCheckpoint,
  trustedScope,
}) {
  const candidate = await validateCandidate(input);
  if (!trustedScope || !SCOPE_TEXT(trustedScope.registryId) ||
      !SCOPE_TEXT(trustedScope.trustDomain) ||
      candidate.registryId !== trustedScope.registryId ||
      candidate.trustDomain !== trustedScope.trustDomain) {
    throw new TypeError("candidate scope does not match trusted verifier scope.");
  }
  requireMethod(primaryStore, "acceptRevision", "primaryStore");
  requireMethod(witness, "compareAndAdvance", "witness");
  requireMethod(journal, "begin", "journal");
  requireMethod(journal, "markPrimaryCommitted", "journal");
  requireMethod(journal, "markWitnessPending", "journal");
  requireMethod(journal, "markBothCommitted", "journal");
  if (typeof verifyCheckpoint !== "function") {
    throw new TypeError("verifyCheckpoint must be a function.");
  }

  const record = await journal.begin(candidate);
  if (!record || !["NEW", "PRIMARY_COMMITTED_WITNESS_PENDING", "BOTH_COMMITTED"].includes(record.state)) {
    throw new Error("journal returned an unknown or unsafe transaction state.");
  }
  if (record.requestId !== candidate.requestId) {
    throw new Error("journaled transaction identity does not match this request.");
  }

  if (record.state === "BOTH_COMMITTED") {
    if (!record.checkpoint || !(await verifyCheckpoint(record.checkpoint, candidate))) {
      throw new Error("journaled checkpoint verification failed.");
    }
    return Object.freeze({ state: "BOTH_COMMITTED", requestId: candidate.requestId,
      checkpoint: record.checkpoint });
  }

  if (record.state === "NEW") {
    const primaryResult = await primaryStore.acceptRevision(candidate);
    assertAuthorizingPrimary(primaryResult);
    await journal.markPrimaryCommitted(candidate);
  }

  let witnessResult;
  try {
    witnessResult = await witness.compareAndAdvance(candidate);
  } catch (error) {
    await journal.markWitnessPending(candidate);
    throw error;
  }

  let checkpoint;
  try {
    checkpoint = assertWitnessOutcome(witnessResult);
    if (!(await verifyCheckpoint(checkpoint, candidate))) {
      throw new Error("witness checkpoint verification failed.");
    }
  } catch (error) {
    await journal.markWitnessPending(candidate);
    throw error;
  }

  const finalized = await journal.markBothCommitted(candidate, checkpoint);
  if (!finalized || finalized.state !== "BOTH_COMMITTED" ||
      finalized.requestId !== candidate.requestId ||
      !finalized.checkpoint ||
      finalized.checkpoint.sequence !== checkpoint.sequence ||
      finalized.checkpoint.digest !== checkpoint.digest) {
    throw new Error("journal did not durably confirm the exact BOTH_COMMITTED checkpoint for this request.");
  }
  return Object.freeze({ state: "BOTH_COMMITTED", requestId: candidate.requestId, checkpoint });
}
