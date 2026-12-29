import { compareJcsPropertyNames } from "./security-gate-jcs-key-order.js";
import {
  isVerifiedAdminRotationAuthorization,
  isVerifiedWitnessHead,
  verifyWitnessHead,
} from "./security-gate-admin-rotation-authorization.js";
import { isValidatedTrustBundle } from "./security-gate-trust-bundle.js";
import {
  isVerifiedWitnessHead as isIndependentVerifiedWitnessHead,
  verifyWitnessProof,
} from "./security-gate-witness-protocol.js";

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
    const keys = Object.keys(value).sort(compareJcsPropertyNames);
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


const verifiedActivationSchedules = new WeakSet();

/**
 * Re-read and reconstruct the latest rotation schedule from a trusted Witness
 * history provider. The provider is local deployment configuration, never
 * request data. verifyHistory MUST verify both signatures, full predecessor
 * continuity, current-head freshness, inclusion of the supplied latest
 * ROOT_KEY_ROTATED event, and absence of any later rotation event.
 *
 * This function deliberately does not treat the R3 in-memory schedule object
 * as durable authority. Call it after every process restart.
 */
/** TEST-ONLY legacy Boolean adapter; production must use the proof-based entry point. */
export async function reconstructVerifiedActivationScheduleTestOnly(validatedBundle, witnessHistoryProvider) {
  if (globalThis.process?.env?.MBREG1_ALLOW_LEGACY_BOOLEAN_TEST_ADAPTER !== "1") {
    throw new Error("legacy Boolean Witness adapter is disabled outside explicit test mode.");
  }
  if (!isValidatedTrustBundle(validatedBundle)) {
    throw new TypeError("a validator-issued Trust Bundle is required");
  }
  if (!witnessHistoryProvider ||
      typeof witnessHistoryProvider.readCurrentState !== "function" ||
      typeof witnessHistoryProvider.verifyHistory !== "function") {
    throw new TypeError("trusted Witness history provider must implement readCurrentState() and verifyHistory().");
  }
  const scope = Object.freeze({
    protocol: validatedBundle.protocol,
    registryId: validatedBundle.registryId,
    trustDomain: validatedBundle.trustDomain,
  });
  const state = await witnessHistoryProvider.readCurrentState(scope);
  if (!state || typeof state !== "object" || Array.isArray(state) ||
      Object.keys(state).sort(compareJcsPropertyNames).join(",") !== "currentHead,latestRotationEvent") {
    throw new Error("Witness history provider returned an incomplete or unknown state shape.");
  }
  const { currentHead, latestRotationEvent } = state;
  if (!currentHead || typeof currentHead !== "object" || Array.isArray(currentHead) ||
      (latestRotationEvent !== null &&
       (!latestRotationEvent || typeof latestRotationEvent !== "object" || Array.isArray(latestRotationEvent)))) {
    throw new Error("Witness history provider returned malformed checkpoint state.");
  }
  const currentBytes = new TextEncoder().encode(canonicalJson(currentHead));
  const rotationBytes = latestRotationEvent === null
    ? null
    : new TextEncoder().encode(canonicalJson(latestRotationEvent));
  const verifyCompleteHistory = async (targetBytes, bundle) => {
    if (bundle.digest !== validatedBundle.digest) return false;
    const isCurrentTarget = targetBytes instanceof Uint8Array &&
      targetBytes.length === currentBytes.length && targetBytes.every((value, index) => value === currentBytes[index]);
    const isRotationTarget = rotationBytes instanceof Uint8Array &&
      targetBytes instanceof Uint8Array && targetBytes.length === rotationBytes.length &&
      targetBytes.every((value, index) => value === rotationBytes[index]);
    if (!isCurrentTarget && !isRotationTarget) return false;
    return (await witnessHistoryProvider.verifyHistory(targetBytes, {
      currentRaw: currentBytes, rotationRaw: rotationBytes, bundle,
    })) === true;
  };

  const current = await verifyWitnessHead(currentHead, validatedBundle, verifyCompleteHistory);
  if (!isVerifiedWitnessHead(current)) throw new Error("current Witness head did not pass cryptographic verification.");
  if (latestRotationEvent === null) {
    if (current.eventType === "ROOT_KEY_ROTATED") {
      throw new Error("current Witness head is a rotation event but provider reported no active rotation history.");
    }
    const active = validatedBundle.keys[current.rootKeyId];
    if (!active || active.status !== "ACTIVE") {
      throw new Error("current Witness root key is not ACTIVE in the validated Trust Bundle.");
    }
    const state = Object.freeze({
      oldRootKeyId: null,
      nextRootKeyId: null,
      activationRevision: null,
      requestId: null,
      eventSequence: null,
      eventCheckpointDigest: null,
      bundleDigest: validatedBundle.digest,
      currentRevision: current.revision,
      currentRootKeyId: current.rootKeyId,
    });
    verifiedActivationSchedules.add(state);
    return state;
  }

  const rotation = await verifyWitnessHead(latestRotationEvent, validatedBundle, verifyCompleteHistory);
  if (!isVerifiedWitnessHead(rotation) || rotation.eventType !== "ROOT_KEY_ROTATED") {
    throw new Error("latest rotation history entry is not a verified ROOT_KEY_ROTATED event.");
  }
  if (!rotation.requestId || !rotation.nextRootKeyId ||
      !Number.isSafeInteger(rotation.activationRevision) ||
      rotation.sequence > current.sequence || rotation.revision > current.revision ||
      (rotation.sequence === current.sequence && rotation.checkpointDigest !== current.checkpointDigest) ||
      (current.eventType === "ROOT_KEY_ROTATED" && current.requestId !== rotation.requestId)) {
    throw new Error("latest rotation event is stale or incomplete relative to current Witness head.");
  }
  const expectedActiveRoot = current.revision < rotation.activationRevision
    ? rotation.rootKeyId
    : rotation.nextRootKeyId;
  if (current.rootKeyId !== expectedActiveRoot) {
    throw new Error("current active root key conflicts with the Witness activation revision fence.");
  }
  if (current.eventType === "ROOT_KEY_ROTATED") {
    const currentRotationIdentity = [
      current.protocol, current.registryId, current.trustDomain,
      current.revision, current.sequence, current.checkpointDigest,
      current.rootKeyId, current.payloadDigest, current.requestId,
      current.nextRootKeyId, current.activationRevision,
      current.rotationProofDigest, current.adminAuthorizationDigest,
      current.policyId,
    ];
    const latestRotationIdentity = [
      rotation.protocol, rotation.registryId, rotation.trustDomain,
      rotation.revision, rotation.sequence, rotation.checkpointDigest,
      rotation.rootKeyId, rotation.payloadDigest, rotation.requestId,
      rotation.nextRootKeyId, rotation.activationRevision,
      rotation.rotationProofDigest, rotation.adminAuthorizationDigest,
      rotation.policyId,
    ];
    if (currentRotationIdentity.some((value, index) => value !== latestRotationIdentity[index])) {
      throw new Error("current Witness rotation head does not match latest rotation event.");
    }
  }
  const oldKey = validatedBundle.keys[rotation.rootKeyId];
  const nextKey = validatedBundle.keys[rotation.nextRootKeyId];
  if (!oldKey || !nextKey) {
    throw new Error("rotation schedule references a key missing from the validated Trust Bundle.");
  }
  if (oldKey.status === "REVOKED" || nextKey.status === "REVOKED" || nextKey.status === "RETIRED") {
    throw new Error("rotation schedule references a revoked or retired root key.");
  }
  if (current.revision < rotation.activationRevision && nextKey.status !== "PREAUTHORIZED") {
    throw new Error("next root key is not PREAUTHORIZED before activation.");
  }
  if (current.revision >= rotation.activationRevision && nextKey.status !== "ACTIVE") {
    throw new Error("next root key is not ACTIVE at or after activation.");
  }
  const active = validatedBundle.keys[current.rootKeyId];
  if (!active || active.status !== "ACTIVE") {
    throw new Error("current Witness root key is not ACTIVE in the validated Trust Bundle.");
  }
  const schedule = Object.freeze({
    oldRootKeyId: rotation.rootKeyId,
    nextRootKeyId: rotation.nextRootKeyId,
    activationRevision: rotation.activationRevision,
    requestId: rotation.requestId,
    eventSequence: rotation.sequence,
    eventCheckpointDigest: rotation.checkpointDigest,
    bundleDigest: validatedBundle.digest,
    currentRevision: current.revision,
    currentRootKeyId: current.rootKeyId,
  });
  verifiedActivationSchedules.add(schedule);
  return schedule;
}


export async function reconstructVerifiedActivationSchedule(
  validatedBundle, witnessProofProvider, witnessTrustPolicy, witnessAnchorStore,
) {
  if (!isValidatedTrustBundle(validatedBundle)) {
    throw new TypeError("a validator-issued Trust Bundle is required");
  }
  if (!witnessProofProvider || typeof witnessProofProvider.readCurrentProof !== "function") {
    throw new TypeError("trusted Witness proof provider must implement readCurrentProof().");
  }
  if (witnessTrustPolicy.protocol !== validatedBundle.protocol ||
      witnessTrustPolicy.registryId !== validatedBundle.registryId ||
      witnessTrustPolicy.trustDomain !== validatedBundle.trustDomain) {
    throw new TypeError("Witness trust policy scope does not match validated Trust Bundle.");
  }
  const scope = Object.freeze({
    protocol: validatedBundle.protocol,
    registryId: validatedBundle.registryId,
    trustDomain: validatedBundle.trustDomain,
  });
  const response = await witnessProofProvider.readCurrentProof(scope);
  if (!response || typeof response !== "object" || Array.isArray(response) ||
      Object.keys(response).sort(compareJcsPropertyNames).join(",") !== "envelope,transportObservedEndpoint") {
    throw new Error("Witness proof provider returned an incomplete or unknown response shape.");
  }
  const head = await verifyWitnessProof(response.envelope, witnessTrustPolicy, witnessAnchorStore, {
    transportObservedEndpoint: response.transportObservedEndpoint,
  });
  if (!isIndependentVerifiedWitnessHead(head)) {
    throw new Error("Witness proof did not produce a process-verified head.");
  }
  let history;
  try {
    history = JSON.parse(new TextDecoder().decode(head.eventPayloadBytes));
  } catch {
    throw new Error("verified Witness event history could not be decoded.");
  }
  const latestRotation = [...history.events].reverse().find(event => event.eventType === "ROOT_KEY_ROTATED");
  if (!latestRotation) {
    const activeKeys = Object.entries(validatedBundle.keys).filter(([, value]) => value.status === "ACTIVE");
    if (activeKeys.length !== 1) {
      throw new Error("no-rotation state requires exactly one ACTIVE Trust Bundle key.");
    }
    const schedule = Object.freeze({
      oldRootKeyId: null,
      nextRootKeyId: null,
      activationRevision: null,
      requestId: null,
      eventSequence: null,
      eventCheckpointDigest: null,
      bundleDigest: validatedBundle.digest,
      currentRevision: head.revision,
      currentRootKeyId: activeKeys[0][0],
    });
    verifiedActivationSchedules.add(schedule);
    return schedule;
  }

  const rotation = latestRotation.payload;
  const oldRootKeyId = rotation.rootKeyId;
  const nextRootKeyId = rotation.nextRootKeyId;
  const oldKey = validatedBundle.keys[oldRootKeyId];
  const nextKey = validatedBundle.keys[nextRootKeyId];
  if (!oldKey || !nextKey) {
    throw new Error("verified rotation history references a key missing from the validated Trust Bundle.");
  }
  if (oldKey.status === "REVOKED" || nextKey.status === "REVOKED" || nextKey.status === "RETIRED") {
    throw new Error("verified rotation history references a revoked or retired root key.");
  }
  let currentRootKeyId;
  if (head.revision < rotation.activationRevision) {
    if (nextKey.status !== "PREAUTHORIZED") {
      throw new Error("next root key is not PREAUTHORIZED before activation.");
    }
    currentRootKeyId = oldRootKeyId;
  } else {
    if (nextKey.status !== "ACTIVE") {
      throw new Error("next root key is not ACTIVE at or after activation.");
    }
    currentRootKeyId = nextRootKeyId;
  }
  const active = validatedBundle.keys[currentRootKeyId];
  if (!active || active.status !== "ACTIVE") {
    throw new Error("current root key is not ACTIVE in the validated Trust Bundle.");
  }
  const schedule = Object.freeze({
    oldRootKeyId,
    nextRootKeyId,
    activationRevision: rotation.activationRevision,
    requestId: rotation.requestId,
    eventSequence: latestRotation.sequence,
    // This digest binds the entire complete history, including this event.
    eventCheckpointDigest: head.checkpointDigest,
    bundleDigest: validatedBundle.digest,
    currentRevision: head.revision,
    currentRootKeyId,
  });
  verifiedActivationSchedules.add(schedule);
  return schedule;
}

export function isVerifiedActivationSchedule(value) {
  return Boolean(value && verifiedActivationSchedules.has(value));
}
