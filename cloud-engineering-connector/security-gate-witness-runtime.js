import { fetchWitnessProof } from "./security-gate-witness-protocol.js";
import { reconstructVerifiedActivationSchedule } from "./security-gate-root-rotation-transaction.js";
import { createAuthenticatedRegistryVerifier } from "./security-gate-registry-snapshot.js";

function assertHttpsTrustPolicy(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new TypeError("a pinned Witness trust policy is required.");
  }
  for (const field of ["protocol", "registryId", "trustDomain", "witnessId", "logId", "endpointUrl"]) {
    if (typeof policy[field] !== "string" || !policy[field] || policy[field].trim() !== policy[field]) {
      throw new TypeError("Witness trust policy " + field + " is required.");
    }
  }
  let endpoint;
  try { endpoint = new URL(policy.endpointUrl); } catch {
    throw new TypeError("pinned Witness endpoint URL is invalid.");
  }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) {
    throw new TypeError("pinned Witness endpoint must be an HTTPS URL without credentials or fragment.");
  }
  if (policy.protocol !== "MBREG1") {
    throw new TypeError("pinned Witness protocol must be MBREG1.");
  }
}

export class PinnedHttpsWitnessProofProvider {
  constructor(trustPolicy) {
    assertHttpsTrustPolicy(trustPolicy);
    this._trustPolicy = trustPolicy;
    Object.freeze(this);
  }

  async readCurrentProof(scope) {
    const policy = this._trustPolicy;
    if (!scope || typeof scope !== "object" || Array.isArray(scope) ||
        scope.protocol !== policy.protocol ||
        scope.registryId !== policy.registryId ||
        scope.trustDomain !== policy.trustDomain) {
      throw new TypeError("requested Witness proof scope does not match the pinned trust policy.");
    }
    return fetchWitnessProof(policy.endpointUrl, policy);
  }
}

/**
 * Production composition seam for R4 snapshot verification.
 *
 * The deployment must inject a genuinely independent, durable CAS anchor and
 * the existing independent root-rotation transaction adapters. This factory
 * wires the real HTTPS proof reader -> local cryptographic verifier -> schedule
 * reconstruction -> schema-v2 root-selection callback. It does not create or
 * provision an anchor and makes no claim about its administrative independence.
 */
export function createIndependentR4RegistryVerifier({
  validatedTrustBundle,
  witnessTrustPolicy,
  witnessAnchorStore,
  revisionStore,
  registryId,
  trustDomain,
  witnessTransaction,
  maxSnapshotAgeSeconds = 300,
  maxClockSkewSeconds = 60,
}) {
  if (!witnessAnchorStore ||
      typeof witnessAnchorStore.readAnchor !== "function" ||
      typeof witnessAnchorStore.compareAndSwap !== "function") {
    throw new TypeError("an independently operated external Witness CAS anchor is required.");
  }
  if (!revisionStore || typeof revisionStore.acceptRevision !== "function") {
    throw new TypeError("an injected monotonic registry revision store is required.");
  }
  if (!witnessTransaction) {
    throw new TypeError("the independent root-rotation transaction adapters are required.");
  }
  const proofProvider = new PinnedHttpsWitnessProofProvider(witnessTrustPolicy);
  const activationScheduleProvider = () => reconstructVerifiedActivationSchedule(
    validatedTrustBundle, proofProvider, witnessTrustPolicy, witnessAnchorStore,
  );
  return createAuthenticatedRegistryVerifier({
    rootPublicKeyRaw: null,
    revisionStore,
    registryId,
    trustDomain,
    witnessTransaction,
    requireIndependentWitness: true,
    maxSnapshotAgeSeconds,
    maxClockSkewSeconds,
    validatedTrustBundle,
    activationScheduleProvider,
  });
}
