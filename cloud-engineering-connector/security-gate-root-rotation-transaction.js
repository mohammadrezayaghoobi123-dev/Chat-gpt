import {
  isVerifiedAdminRotationAuthorization,
  isVerifiedWitnessHead,
  verifyWitnessHead,
} from "./security-gate-admin-rotation-authorization.js";
import { isValidatedTrustBundle } from "./security-gate-trust-bundle.js";

const EVENT_DOMAIN = new TextEncoder().encode("MBREG1-ROOT-ROTATION-EVENT-v1\0");
const DIGEST = /^[0-9a-f]{64}$/;
const verifiedRootRotationCandidates = new WeakSet();

function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("root rotation event numbers must be safe integers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new TypeError("root rotation event contains unsupported JSON data");
}
function bytes(value) { return new TextEncoder().encode(value); }
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
function validateCandidate(candidate) {
  if (!candidate || candidate.eventType !== "ROOT_KEY_ROTATED" ||
      candidate.protocol !== "MBREG1" ||
      typeof candidate.registryId !== "string" || !candidate.registryId ||
      typeof candidate.trustDomain !== "string" || !candidate.trustDomain ||
      !Number.isSafeInteger(candidate.revision) || candidate.revision < 1 ||
      typeof candidate.payloadDigest !== "string" || !DIGEST.test(candidate.payloadDigest) ||
      typeof candidate.requestId !== "string" || !candidate.requestId ||
      typeof candidate.predecessorCheckpointDigest !== "string" || !DIGEST.test(candidate.predecessorCheckpointDigest) ||
      !Number.isSafeInteger(candidate.predecessorWitnessSequence) || candidate.predecessorWitnessSequence < 0 ||
      typeof candidate.rootKeyId !== "string" || !candidate.rootKeyId ||
      typeof candidate.policyId !== "string" || !candidate.policyId ||
      typeof candidate.nextRootKeyId !== "string" || !candidate.nextRootKeyId ||
      candidate.nextRootKeyId === candidate.rootKeyId ||
      !Number.isSafeInteger(candidate.activationRevision) || candidate.activationRevision <= candidate.revision ||
      typeof candidate.rotationProofDigest !== "string" || !DIGEST.test(candidate.rotationProofDigest) ||
      typeof candidate.adminAuthorizationDigest !== "string" || !DIGEST.test(candidate.adminAuthorizationDigest)) {
    throw new TypeError("ROOT_KEY_ROTATED candidate is malformed");
  }
  return Object.freeze({
    eventType: candidate.eventType,
    protocol: candidate.protocol,
    registryId: candidate.registryId,
    trustDomain: candidate.trustDomain,
    revision: candidate.revision,
    payloadDigest: candidate.payloadDigest,
    requestId: candidate.requestId,
    predecessorCheckpointDigest: candidate.predecessorCheckpointDigest,
    predecessorWitnessSequence: candidate.predecessorWitnessSequence,
    rootKeyId: candidate.rootKeyId,
    nextRootKeyId: candidate.nextRootKeyId,
    activationRevision: candidate.activationRevision,
    rotationProofDigest: candidate.rotationProofDigest,
    adminAuthorizationDigest: candidate.adminAuthorizationDigest,
    policyId: candidate.policyId,
  });
}

export function isVerifiedRootRotationCandidate(value) {
  return Boolean(value && verifiedRootRotationCandidates.has(value));
}

export function buildRootRotationCandidate(validatedBundle, verifiedWitnessHead, verifiedAdminAuthorization) {
  if (!isValidatedTrustBundle(validatedBundle)) throw new TypeError("a validator-issued Trust Bundle is required");
  if (!isVerifiedWitnessHead(verifiedWitnessHead)) throw new TypeError("a process-verified Witness head is required");
  if (!isVerifiedAdminRotationAuthorization(verifiedAdminAuthorization)) {
    throw new TypeError("a process-verified R3 admin authorization is required");
  }
  if (verifiedWitnessHead.protocol !== validatedBundle.protocol
      || verifiedWitnessHead.registryId !== validatedBundle.registryId
      || verifiedWitnessHead.trustDomain !== validatedBundle.trustDomain) {
    throw new TypeError("verified Witness head scope does not match validated Trust Bundle");
  }
  if (verifiedAdminAuthorization.bundleDigest !== validatedBundle.digest
      || verifiedAdminAuthorization.expectedPreviousCheckpointDigest !== verifiedWitnessHead.checkpointDigest
      || verifiedAdminAuthorization.oldRootKeyId !== verifiedWitnessHead.rootKeyId
      || verifiedAdminAuthorization.activationRevision <= verifiedWitnessHead.revision) {
    throw new TypeError("R3 admin authorization does not bind the current verified Witness head");
  }
  const candidate = validateCandidate({
    eventType: "ROOT_KEY_ROTATED",
    protocol: validatedBundle.protocol,
    registryId: validatedBundle.registryId,
    trustDomain: validatedBundle.trustDomain,
    revision: verifiedWitnessHead.revision,
    payloadDigest: verifiedWitnessHead.payloadDigest,
    requestId: verifiedAdminAuthorization.requestId,
    predecessorCheckpointDigest: verifiedWitnessHead.checkpointDigest,
    predecessorWitnessSequence: verifiedWitnessHead.sequence,
    rootKeyId: verifiedWitnessHead.rootKeyId,
    nextRootKeyId: verifiedAdminAuthorization.newRootKeyId,
    activationRevision: verifiedAdminAuthorization.activationRevision,
    rotationProofDigest: verifiedAdminAuthorization.rotationStatementDigest,
    adminAuthorizationDigest: verifiedAdminAuthorization.authorizationDigest,
    policyId: verifiedAdminAuthorization.policyId,
  });
  verifiedRootRotationCandidates.add(candidate);
  return candidate;
}

export async function rootRotationEventDigest(candidate) {
  const valid = validateCandidate(candidate);
  return sha256Hex(concat(EVENT_DOMAIN, bytes(canonicalJson(valid))));
}

function expectedCheckpoint(candidate) {
  return {
    eventType: "ROOT_KEY_ROTATED",
    protocol: candidate.protocol,
    registryId: candidate.registryId,
    trustDomain: candidate.trustDomain,
    revision: candidate.revision,
    payloadDigest: candidate.payloadDigest,
    sequence: candidate.predecessorWitnessSequence + 1,
    previousCheckpointDigest: candidate.predecessorCheckpointDigest,
    rootKeyId: candidate.rootKeyId,
    nextRootKeyId: candidate.nextRootKeyId,
    activationRevision: candidate.activationRevision,
    rotationProofDigest: candidate.rotationProofDigest,
    adminAuthorizationDigest: candidate.adminAuthorizationDigest,
    policyId: candidate.policyId,
    requestId: candidate.requestId,
  };
}
async function verifyRotationCheckpoint(checkpoint, candidate, validatedBundle, verifyCheckpoint) {
  const expected = expectedCheckpoint(candidate);
  return verifyWitnessHead(checkpoint, validatedBundle, async raw => {
    let parsed;
    try { parsed = JSON.parse(new TextDecoder().decode(raw)); } catch { return false; }
    for (const [field, value] of Object.entries(expected)) {
      if (typeof parsed[field] !== typeof value || parsed[field] !== value) return false;
    }
    return (await verifyCheckpoint(raw, candidate)) === true;
  });
}
function headMatchesCandidate(head, candidate) {
  return isVerifiedWitnessHead(head) &&
    head.protocol === candidate.protocol &&
    head.registryId === candidate.registryId &&
    head.trustDomain === candidate.trustDomain &&
    head.revision === candidate.revision &&
    head.payloadDigest === candidate.payloadDigest &&
    head.sequence === candidate.predecessorWitnessSequence + 1 &&
    head.rootKeyId === candidate.rootKeyId &&
    head.eventType === "ROOT_KEY_ROTATED" &&
    head.requestId === candidate.requestId &&
    head.nextRootKeyId === candidate.nextRootKeyId &&
    head.activationRevision === candidate.activationRevision &&
    head.rotationProofDigest === candidate.rotationProofDigest &&
    head.adminAuthorizationDigest === candidate.adminAuthorizationDigest &&
    head.policyId === candidate.policyId;
}
function outcome(result) { return result?.outcome?.value ?? result?.outcome; }
function requireMethod(target, method, label) {
  if (!target || typeof target[method] !== "function") throw new TypeError(`${label} must implement ${method}().`);
}
async function finalFence(candidate, recordCheckpoint, readCurrentHead) {
  const current = await readCurrentHead();
  if (!isVerifiedWitnessHead(current)) throw new Error("final Witness sequence fence requires a process-verified current head");
  if (headMatchesCandidate(current, candidate) &&
      recordCheckpoint?.sequence === current.sequence &&
      recordCheckpoint?.digest === current.checkpointDigest) {
    return Object.freeze({
      state: "BOTH_COMMITTED",
      requestId: candidate.requestId,
      authorized: true,
      witnessHead: current,
      activationSchedule: Object.freeze({
        oldRootKeyId: candidate.rootKeyId,
        nextRootKeyId: candidate.nextRootKeyId,
        activationRevision: candidate.activationRevision,
        requestId: candidate.requestId,
        eventSequence: current.sequence,
        eventCheckpointDigest: current.checkpointDigest,
      }),
    });
  }
  return Object.freeze({
    state: "SUPERSEDED",
    requestId: candidate.requestId,
    authorized: false,
    witnessHead: current,
    activationSchedule: null,
  });
}

export async function commitRootRotationWithWitness({
  candidate: input,
  validatedBundle,
  trustedScope,
  primaryStore,
  witness,
  journal,
  verifyCheckpoint,
  readCurrentHead,
}) {
  if (!isVerifiedRootRotationCandidate(input)) throw new TypeError("a process-verified root-rotation candidate is required");
  const candidate = validateCandidate(input);
  if (!isValidatedTrustBundle(validatedBundle)) throw new TypeError("validator-issued Trust Bundle is required");
  if (!trustedScope || trustedScope.registryId !== candidate.registryId ||
      trustedScope.trustDomain !== candidate.trustDomain ||
      validatedBundle.protocol !== candidate.protocol ||
      validatedBundle.registryId !== candidate.registryId ||
      validatedBundle.trustDomain !== candidate.trustDomain) {
    throw new TypeError("root rotation candidate scope does not match trusted scope");
  }
  requireMethod(primaryStore, "appendRootRotation", "primaryStore");
  requireMethod(witness, "appendRootRotation", "witness");
  for (const method of ["begin", "markPrimaryCommitted", "markWitnessPending", "markBothCommitted"]) {
    requireMethod(journal, method, "journal");
  }
  if (typeof verifyCheckpoint !== "function" || typeof readCurrentHead !== "function") {
    throw new TypeError("checkpoint verifier and current-head reader are required");
  }

  const record = await journal.begin(candidate);
  if (!record || !["NEW", "PRIMARY_COMMITTED_WITNESS_PENDING", "BOTH_COMMITTED"].includes(record.state)) {
    throw new Error("journal returned an unknown or unsafe root-rotation state");
  }
  if (record.requestId !== candidate.requestId) throw new Error("journaled root-rotation identity does not match request");
  if (record.state === "BOTH_COMMITTED") {
    return finalFence(candidate, record.checkpoint, readCurrentHead);
  }

  if (record.state === "NEW") {
    const primaryResult = await primaryStore.appendRootRotation(candidate);
    if (!["ACCEPTED", "IDEMPOTENT"].includes(outcome(primaryResult))) {
      throw new Error(`Primary ROOT_KEY_ROTATED append rejected: ${String(outcome(primaryResult))}`);
    }
    const primaryJournalRecord = await journal.markPrimaryCommitted(candidate);
    if (!primaryJournalRecord ||
        primaryJournalRecord.state !== "PRIMARY_COMMITTED_WITNESS_PENDING" ||
        primaryJournalRecord.requestId !== candidate.requestId) {
      throw new Error("journal did not confirm exact PRIMARY_COMMITTED_WITNESS_PENDING state");
    }
  }

  try {
    const witnessResult = await witness.appendRootRotation(candidate);
    if (!["ROTATED", "IDEMPOTENT"].includes(outcome(witnessResult))) {
      throw new Error(`Witness ROOT_KEY_ROTATED append rejected: ${String(outcome(witnessResult))}`);
    }
    if (!witnessResult.checkpoint || typeof witnessResult.checkpoint !== "object") {
      throw new Error("Witness ROOT_KEY_ROTATED checkpoint is missing");
    }
    const verifiedHead = await verifyRotationCheckpoint(
      witnessResult.checkpoint, candidate, validatedBundle, verifyCheckpoint
    );
    const normalized = { sequence: verifiedHead.sequence, digest: verifiedHead.checkpointDigest };
    const finalized = await journal.markBothCommitted(candidate, normalized);
    if (!finalized || finalized.state !== "BOTH_COMMITTED" ||
        finalized.requestId !== candidate.requestId ||
        finalized.checkpoint?.sequence !== normalized.sequence ||
        finalized.checkpoint?.digest !== normalized.digest) {
      throw new Error("journal did not confirm exact BOTH_COMMITTED root rotation");
    }
    return finalFence(candidate, normalized, readCurrentHead);
  } catch (error) {
    await journal.markWitnessPending(candidate);
    throw error;
  }
}
