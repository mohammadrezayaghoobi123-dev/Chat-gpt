import { canonicalJson } from "./orchestrator-protocol.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_KEY_SET_BYTES = 8_192;
const MAX_PERMIT_BYTES = 8_192;
const MAX_CLAIMS_BYTES = 4_096;
const MAX_PUBLIC_KEYS = 2;
const MAX_PERMIT_LIFETIME_SECONDS = 30;
const PERMIT_ISSUANCE_CLOCK_SKEW_SECONDS = 5;
const EXPECTED_KEYS = Object.freeze([
  "action",
  "admissionId",
  "admissionReceiptJti",
  "claimOperationId",
  "executorId",
  "leaseGeneration",
  "membershipId",
  "membershipVersion",
  "nowMs",
  "policyDecisionId",
  "policyRuleResourceDigest",
  "policyRuleVersion",
  "policyScopeEpoch",
  "principalId",
  "projectId",
  "requestDigest",
  "resourceDigest",
  "startReservationId",
  "taskDigest",
  "taskId",
  "taskState",
  "taskVersion",
  "tenantId",
]);
const CLAIM_KEYS = Object.freeze([
  "action",
  "admissionId",
  "admissionReceiptJti",
  "aud",
  "claimOperationId",
  "exp",
  "executorId",
  "iat",
  "iss",
  "jti",
  "leaseGeneration",
  "membershipId",
  "membershipVersion",
  "policyDecisionId",
  "policyRuleResourceDigest",
  "policyRuleVersion",
  "policyScopeEpoch",
  "projectId",
  "requestDigest",
  "resourceDigest",
  "startReservationId",
  "sub",
  "taskDigest",
  "taskId",
  "taskState",
  "taskVersion",
  "tenantId",
  "v",
]);

const RENEWAL_EXPECTED_KEYS = Object.freeze([
  "action",
  "leaseGeneration",
  "leaseMs",
  "leaseRenewalReservationId",
  "leaseUntil",
  "leaseWorkerId",
  "membershipId",
  "membershipVersion",
  "nowMs",
  "principalId",
  "projectId",
  "renewalOperationId",
  "requestDigest",
  "taskDigest",
  "taskId",
  "taskState",
  "taskVersion",
  "tenantId",
  "workerId",
]);
const RENEWAL_CLAIM_KEYS = Object.freeze([
  "action",
  "aud",
  "exp",
  "iat",
  "iss",
  "jti",
  "leaseGeneration",
  "leaseMs",
  "leaseRenewalReservationId",
  "leaseUntil",
  "leaseWorkerId",
  "membershipId",
  "membershipVersion",
  "projectId",
  "renewalOperationId",
  "requestDigest",
  "sub",
  "taskDigest",
  "taskId",
  "taskState",
  "taskVersion",
  "tenantId",
  "v",
  "workerId",
]);

function reject() {
  return Object.assign(new Error("Execution Start Permit rejected."), {
    code: "EXECUTION_START_PERMIT_INVALID",
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, expectedKeys) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== expectedKeys.length ||
      ownKeys.some(key => typeof key !== "string")) return false;
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable ||
        !Object.prototype.hasOwnProperty.call(descriptor, "value")) return false;
  }
  const keys = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  return keys.length === expected.length &&
    keys.every((key, index) => key === expected[index]);
}

function decodeBase64(value, expectedLength) {
  if (typeof value !== "string" ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) ||
      value.length > 64) {
    throw reject();
  }
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
  const canonical = btoa(String.fromCharCode(...bytes));
  if (bytes.length !== expectedLength || canonical !== value) {
    bytes.fill(0);
    throw reject();
  }
  return bytes;
}

function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw reject();
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const bytes = Uint8Array.from(atob(padded), character => character.charCodeAt(0));
  const canonical = btoa(String.fromCharCode(...bytes))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  if (canonical !== value ||
      (expectedLength !== null && bytes.byteLength !== expectedLength)) {
    bytes.fill(0);
    throw reject();
  }
  return bytes;
}

function validateIdentifier(value) {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function validateExpected(expected) {
  if (!hasExactKeys(expected, EXPECTED_KEYS) ||
      !validateIdentifier(expected.tenantId) ||
      !validateIdentifier(expected.projectId) ||
      !validateIdentifier(expected.principalId) ||
      !validateIdentifier(expected.taskId) ||
      !validateIdentifier(expected.admissionId) ||
      !validateIdentifier(expected.admissionReceiptJti) ||
      !validateIdentifier(expected.claimOperationId) ||
      !validateIdentifier(expected.membershipId) ||
      !validateIdentifier(expected.policyDecisionId) ||
      !validateIdentifier(expected.executorId) ||
      !validateIdentifier(expected.startReservationId) ||
      !SHA256.test(expected.taskDigest ?? "") ||
      !SHA256.test(expected.resourceDigest ?? "") ||
      !SHA256.test(expected.requestDigest ?? "") ||
      !(expected.policyRuleResourceDigest === "*" ||
        SHA256.test(expected.policyRuleResourceDigest ?? "")) ||
      typeof expected.action !== "string" ||
      expected.action.length < 1 ||
      expected.action.length > 128 ||
      expected.action.trim() !== expected.action ||
      /[\u0000-\u001f\u007f]/.test(expected.action) ||
      !Number.isSafeInteger(expected.membershipVersion) || expected.membershipVersion < 1 ||
      !Number.isSafeInteger(expected.policyScopeEpoch) || expected.policyScopeEpoch < 0 ||
      !Number.isSafeInteger(expected.policyRuleVersion) || expected.policyRuleVersion < 1 ||
      !Number.isSafeInteger(expected.taskVersion) || expected.taskVersion < 1 ||
      !Number.isSafeInteger(expected.leaseGeneration) || expected.leaseGeneration < 1 ||
      !["SCHEDULED", "RUNNING", "VERIFYING"].includes(expected.taskState) ||
      !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) {
    throw reject();
  }
}

function loadTrustedPublicKey(publicKeySet, tenantId, keyId, nowMs) {
  if (typeof publicKeySet !== "string" ||
      publicKeySet.length < 2 ||
      new TextEncoder().encode(publicKeySet).byteLength > MAX_KEY_SET_BYTES) {
    throw reject();
  }

  let parsed;
  try {
    parsed = JSON.parse(publicKeySet);
  } catch {
    throw reject();
  }

  if (canonicalJson(parsed) !== publicKeySet ||
      !hasExactKeys(parsed, ["tenantId", "keys"]) ||
      parsed.tenantId !== tenantId ||
      !isRecord(parsed.keys)) {
    throw reject();
  }

  const entries = Object.entries(parsed.keys);
  if (entries.length < 1 || entries.length > MAX_PUBLIC_KEYS) throw reject();
  for (const [candidateKeyId, candidate] of entries) {
    const baseShape = hasExactKeys(candidate, ["algorithm", "status", "publicKey"]);
    const graceShape = hasExactKeys(candidate, ["algorithm", "status", "publicKey", "verifyOnlyUntil"]);
    if (!KEY_ID.test(candidateKeyId) ||
        (!baseShape && !graceShape) ||
        candidate.algorithm !== "Ed25519" ||
        !["active", "verify_only", "revoked"].includes(candidate.status) ||
        (candidate.status === "verify_only" && !graceShape) ||
        (graceShape && (!Number.isSafeInteger(candidate.verifyOnlyUntil) || candidate.verifyOnlyUntil < 1)) ||
        (candidate.status === "active" && graceShape)) {
      throw reject();
    }
    const candidateBytes = decodeBase64(candidate.publicKey, 32);
    candidateBytes.fill(0);
  }

  const metadata = Object.prototype.hasOwnProperty.call(parsed.keys, keyId)
    ? parsed.keys[keyId]
    : null;
  const activeMetadata = hasExactKeys(metadata, ["algorithm", "status", "publicKey"]) &&
    metadata.status === "active";
  const verifyOnlyMetadata = hasExactKeys(metadata, ["algorithm", "status", "publicKey", "verifyOnlyUntil"]) &&
    metadata.status === "verify_only" &&
    Number.isSafeInteger(metadata.verifyOnlyUntil) &&
    metadata.verifyOnlyUntil > nowMs;
  if (metadata.algorithm !== "Ed25519" || (!activeMetadata && !verifyOnlyMetadata)) {
    throw reject();
  }

  return decodeBase64(metadata.publicKey, 32);
}

function validateClaims(claims, expected) {
  if (!hasExactKeys(claims, CLAIM_KEYS) ||
      claims.v !== 1 ||
      claims.iss !== "tenant-directory" ||
      claims.aud !== "orchestrator-ledger" ||
      claims.sub !== expected.principalId ||
      claims.tenantId !== expected.tenantId ||
      claims.projectId !== expected.projectId ||
      claims.taskId !== expected.taskId ||
      claims.taskDigest !== expected.taskDigest ||
      claims.admissionId !== expected.admissionId ||
      claims.admissionReceiptJti !== expected.admissionReceiptJti ||
      claims.claimOperationId !== expected.claimOperationId ||
      claims.membershipId !== expected.membershipId ||
      claims.membershipVersion !== expected.membershipVersion ||
      claims.policyScopeEpoch !== expected.policyScopeEpoch ||
      claims.policyRuleVersion !== expected.policyRuleVersion ||
      claims.policyDecisionId !== expected.policyDecisionId ||
      claims.policyRuleResourceDigest !== expected.policyRuleResourceDigest ||
      claims.action !== expected.action ||
      claims.resourceDigest !== expected.resourceDigest ||
      claims.taskVersion !== expected.taskVersion ||
      claims.taskState !== expected.taskState ||
      claims.executorId !== expected.executorId ||
      claims.startReservationId !== expected.startReservationId ||
      claims.leaseGeneration !== expected.leaseGeneration ||
      claims.requestDigest !== expected.requestDigest ||
      !validateIdentifier(claims.jti) ||
      !claims.jti.startsWith("esp-") ||
      !Number.isSafeInteger(claims.iat) || claims.iat < 1 ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= claims.iat ||
      claims.exp - claims.iat > MAX_PERMIT_LIFETIME_SECONDS) {
    throw reject();
  }

  const nowSeconds = Math.floor(expected.nowMs / 1000);
  // TenantDirectory and OrchestratorLedger run in separate Durable Objects.
  // Allow only the same bounded five-second future-iat skew used by Worker assertions;
  // expiry remains strict at the Ledger clock.
  if (claims.iat > nowSeconds + PERMIT_ISSUANCE_CLOCK_SKEW_SECONDS || claims.exp <= nowSeconds) throw reject();
}

function verifiedResult(claims, keyId) {
  return Object.freeze({
    algorithm: "Ed25519",
    keyId,
    tenantId: claims.tenantId,
    projectId: claims.projectId,
    principalId: claims.sub,
    taskId: claims.taskId,
    taskDigest: claims.taskDigest,
    admissionId: claims.admissionId,
    admissionReceiptJti: claims.admissionReceiptJti,
    claimOperationId: claims.claimOperationId,
    membershipId: claims.membershipId,
    membershipVersion: claims.membershipVersion,
    policyScopeEpoch: claims.policyScopeEpoch,
    policyRuleVersion: claims.policyRuleVersion,
    policyDecisionId: claims.policyDecisionId,
    policyRuleResourceDigest: claims.policyRuleResourceDigest,
    action: claims.action,
    resourceDigest: claims.resourceDigest,
    taskVersion: claims.taskVersion,
    taskState: claims.taskState,
    executorId: claims.executorId,
    startReservationId: claims.startReservationId,
    leaseGeneration: claims.leaseGeneration,
    requestDigest: claims.requestDigest,
    jti: claims.jti,
    issuedAt: claims.iat,
    expiresAt: claims.exp,
  });
}

/**
 * Verify a TenantDirectory-signed, tenant-scoped Start Permit.
 *
 * publicKeySet must be constructed from authenticated TenantDirectory
 * metadata by the Ledger. It must never come from the task caller or from
 * a key embedded in the permit. This verifier is intentionally stateless:
 * the Ledger must consume the returned JTI and reservation ID atomically
 * with the Lease write inside its own SQLite transaction.
 */
export async function verifyExecutionStartPermit(publicKeySet, permit, expected) {
  let publicKeyBytes;
  let signatureBytes;
  let payloadBytes;
  let verificationStage = "validate_expected";
  try {
    validateExpected(expected);
    verificationStage = "validate_permit";
    if (typeof permit !== "string" || permit.length < 1 || permit.length > MAX_PERMIT_BYTES) {
      throw reject();
    }

    const parts = permit.split(".");
    if (parts.length !== 4 || parts[0] !== "esp1" || !KEY_ID.test(parts[1])) {
      throw reject();
    }

    verificationStage = "load_trusted_key";
    publicKeyBytes = loadTrustedPublicKey(publicKeySet, expected.tenantId, parts[1], expected.nowMs);
    verificationStage = "decode_claims";
    payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength < 2 || payloadBytes.byteLength > MAX_CLAIMS_BYTES) {
      throw reject();
    }

    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    let claims;
    verificationStage = "parse_claims";
    try {
      claims = JSON.parse(payloadText);
    } catch {
      throw reject();
    }
    verificationStage = "canonical_claims";
    if (canonicalJson(claims) !== payloadText) throw reject();
    verificationStage = "validate_claims";
    validateClaims(claims, expected);

    verificationStage = "decode_signature";
    signatureBytes = decodeBase64Url(parts[3], 64);
    verificationStage = "import_ed25519_key";
    const publicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    verificationStage = "verify_ed25519_signature";
    const signatureValid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signatureBytes,
      new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!signatureValid) throw reject();

    verificationStage = "return_verified_claims";
    return verifiedResult(claims, parts[1]);
  } catch (error) {
    console.log("EXECUTION_PERMIT_VERIFY_STAGE", JSON.stringify({
      stage: verificationStage,
      errorCode: typeof error?.code === "string" ? error.code : null,
      errorName: typeof error?.name === "string" ? error.name : null,
    }));
    throw reject();
  } finally {
    if (publicKeyBytes) publicKeyBytes.fill(0);
    if (signatureBytes) signatureBytes.fill(0);
    if (payloadBytes) payloadBytes.fill(0);
  }
}


function rejectLeaseRenewal() {
  return Object.assign(new Error("Execution Lease-renewal Permit rejected."), {
    code: "EXECUTION_LEASE_RENEWAL_PERMIT_INVALID",
  });
}

function validateLeaseRenewalExpected(expected) {
  if (!hasExactKeys(expected, RENEWAL_EXPECTED_KEYS) ||
      !validateIdentifier(expected.tenantId) ||
      !validateIdentifier(expected.projectId) ||
      !validateIdentifier(expected.principalId) ||
      !validateIdentifier(expected.taskId) ||
      !validateIdentifier(expected.membershipId) ||
      !validateIdentifier(expected.workerId) ||
      !validateIdentifier(expected.leaseWorkerId) ||
      !validateIdentifier(expected.renewalOperationId) ||
      !validateIdentifier(expected.leaseRenewalReservationId) ||
      !SHA256.test(expected.taskDigest ?? "") ||
      !SHA256.test(expected.requestDigest ?? "") ||
      typeof expected.action !== "string" ||
      expected.action.length < 1 ||
      expected.action.length > 128 ||
      expected.action.trim() !== expected.action ||
      /[\u0000-\u001f\u007f]/.test(expected.action) ||
      !Number.isSafeInteger(expected.membershipVersion) || expected.membershipVersion < 1 ||
      !Number.isSafeInteger(expected.taskVersion) || expected.taskVersion < 1 ||
      !Number.isSafeInteger(expected.leaseGeneration) || expected.leaseGeneration < 1 ||
      !Number.isSafeInteger(expected.leaseUntil) || expected.leaseUntil < 1 ||
      !Number.isSafeInteger(expected.leaseMs) || expected.leaseMs < 1 ||
      expected.leaseMs > 86_400_000 ||
      expected.workerId !== expected.leaseWorkerId ||
      !["SCHEDULED", "RUNNING", "VERIFYING"].includes(expected.taskState) ||
      !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) {
    throw rejectLeaseRenewal();
  }
}

function validateLeaseRenewalClaims(claims, expected) {
  if (!hasExactKeys(claims, RENEWAL_CLAIM_KEYS) ||
      claims.v !== 1 ||
      claims.iss !== "tenant-directory" ||
      claims.aud !== "orchestrator-ledger" ||
      claims.sub !== expected.principalId ||
      claims.tenantId !== expected.tenantId ||
      claims.projectId !== expected.projectId ||
      claims.taskId !== expected.taskId ||
      claims.taskDigest !== expected.taskDigest ||
      claims.membershipId !== expected.membershipId ||
      claims.membershipVersion !== expected.membershipVersion ||
      claims.workerId !== expected.workerId ||
      claims.action !== expected.action ||
      claims.taskVersion !== expected.taskVersion ||
      claims.taskState !== expected.taskState ||
      claims.leaseWorkerId !== expected.leaseWorkerId ||
      claims.leaseGeneration !== expected.leaseGeneration ||
      claims.leaseUntil !== expected.leaseUntil ||
      claims.leaseMs !== expected.leaseMs ||
      claims.renewalOperationId !== expected.renewalOperationId ||
      claims.leaseRenewalReservationId !== expected.leaseRenewalReservationId ||
      claims.requestDigest !== expected.requestDigest ||
      !validateIdentifier(claims.jti) ||
      !claims.jti.startsWith("lrp-") ||
      !Number.isSafeInteger(claims.iat) || claims.iat < 1 ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= claims.iat ||
      claims.exp - claims.iat > MAX_PERMIT_LIFETIME_SECONDS) {
    throw rejectLeaseRenewal();
  }

  const nowSeconds = Math.floor(expected.nowMs / 1000);
  // A bounded future-issued allowance handles independent Durable Object clocks.
  // Expiry remains strict so an expired permit cannot be replayed after its deadline.
  if (claims.iat > nowSeconds + PERMIT_ISSUANCE_CLOCK_SKEW_SECONDS ||
      claims.exp <= nowSeconds) {
    throw rejectLeaseRenewal();
  }
}

function verifiedLeaseRenewalResult(claims, keyId) {
  return Object.freeze({
    algorithm: "Ed25519",
    keyId,
    tenantId: claims.tenantId,
    projectId: claims.projectId,
    principalId: claims.sub,
    taskId: claims.taskId,
    taskDigest: claims.taskDigest,
    membershipId: claims.membershipId,
    membershipVersion: claims.membershipVersion,
    workerId: claims.workerId,
    action: claims.action,
    taskVersion: claims.taskVersion,
    taskState: claims.taskState,
    leaseWorkerId: claims.leaseWorkerId,
    leaseGeneration: claims.leaseGeneration,
    leaseUntil: claims.leaseUntil,
    leaseMs: claims.leaseMs,
    renewalOperationId: claims.renewalOperationId,
    leaseRenewalReservationId: claims.leaseRenewalReservationId,
    requestDigest: claims.requestDigest,
    jti: claims.jti,
    issuedAt: claims.iat,
    expiresAt: claims.exp,
  });
}

/**
 * Verify a Directory-signed Lease-renewal Permit against the exact
 * membership, Task and Lease snapshot expected by the Ledger.
 *
 * This verifier is stateless. The Ledger must atomically consume the returned
 * JTI and reservation ID with the Lease update in its own SQLite transaction.
 */
export async function verifyLeaseRenewalPermit(publicKeySet, permit, expected) {
  let publicKeyBytes;
  let signatureBytes;
  let payloadBytes;
  try {
    validateLeaseRenewalExpected(expected);
    if (typeof permit !== "string" || permit.length < 1 || permit.length > MAX_PERMIT_BYTES) {
      throw rejectLeaseRenewal();
    }

    const parts = permit.split(".");
    if (parts.length !== 4 || parts[0] !== "lrp1" || !KEY_ID.test(parts[1])) {
      throw rejectLeaseRenewal();
    }

    publicKeyBytes = loadTrustedPublicKey(
      publicKeySet, expected.tenantId, parts[1], expected.nowMs,
    );
    payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength < 2 || payloadBytes.byteLength > MAX_CLAIMS_BYTES) {
      throw rejectLeaseRenewal();
    }

    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    let claims;
    try {
      claims = JSON.parse(payloadText);
    } catch {
      throw rejectLeaseRenewal();
    }
    if (canonicalJson(claims) !== payloadText) throw rejectLeaseRenewal();
    validateLeaseRenewalClaims(claims, expected);

    signatureBytes = decodeBase64Url(parts[3], 64);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const signatureValid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signatureBytes,
      new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!signatureValid) throw rejectLeaseRenewal();

    return verifiedLeaseRenewalResult(claims, parts[1]);
  } catch (error) {
    console.error("LEASE_RENEWAL_PERMIT_VERIFY_DIAGNOSTIC", error?.code ?? "NO_CODE", error?.message ?? "NO_MESSAGE");
    throw rejectLeaseRenewal();
  } finally {
    if (publicKeyBytes) publicKeyBytes.fill(0);
    if (signatureBytes) signatureBytes.fill(0);
    if (payloadBytes) payloadBytes.fill(0);
  }
}
