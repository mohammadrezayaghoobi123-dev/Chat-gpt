import { TASK_STATES } from "./orchestrator-core.js";
import { canonicalJson, sha256Canonical } from "./orchestrator-protocol.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SECRET_FIELD = /(?:secret|token|password|credential|api[_-]?key|private[_-]?key)/i;
const MAX_KEY_RING_BYTES = 8192;
const MAX_GRANT_BYTES = 4096;
const MAX_TASK_BYTES = 32768;
const MAX_GRANT_LIFETIME_SECONDS = 300;
const MAX_FUTURE_SKEW_SECONDS = 30;
const MAX_KEY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

const CLAIM_KEYS = Object.freeze([
  "action", "admissionId", "aud", "directoryReceiptDigest", "exp", "iat",
  "idempotencyKeyDigest", "inputHash", "iss", "jti", "membershipId",
  "membershipVersion", "policyDecisionId", "policyRuleResourceDigest",
  "policyRuleVersion", "policyScopeEpoch", "projectId", "requestDigest",
  "resourceDigest", "schedulerAssertionDigest", "signerKeysetVersion", "sub", "taskDigest",
  "taskId", "tenantId", "v",
]);
const LEGACY_REGISTRY_CLAIM_KEYS = Object.freeze([
  ...CLAIM_KEYS, "registryLinkageDigest",
].sort(compareCanonicalStrings));
const SCHEDULER_MODE_CLAIM_KEYS = Object.freeze([
  ...CLAIM_KEYS, "admissionMode",
].sort(compareCanonicalStrings));
const REGISTRY_CLAIM_KEYS = Object.freeze([
  ...CLAIM_KEYS, "admissionMode", "registryLinkageDigest",
].sort(compareCanonicalStrings));

function taskAdmissionClaimKeys(value) {
  const hasRegistryLinkage = value?.registryLinkageDigest !== undefined;
  if (value?.admissionMode !== undefined) {
    if (value.admissionMode !== "scheduler_registry") throw reject();
    return hasRegistryLinkage ? REGISTRY_CLAIM_KEYS : SCHEDULER_MODE_CLAIM_KEYS;
  }
  return hasRegistryLinkage ? LEGACY_REGISTRY_CLAIM_KEYS : CLAIM_KEYS;
}

const SCHEDULER_PROOF_KEYS = Object.freeze([
  "admissionId", "aud", "exp", "iat", "iss", "jti", "operation",
  "projectId", "requestDigest", "sub", "taskId", "tenantId", "v",
]);
const DIRECTORY_PROOF_KEYS = Object.freeze([
  "action", "aud", "decision", "exp", "iat", "iss", "jti",
  "membershipId", "membershipVersion", "policyDecisionId",
  "policyRuleResourceDigest", "policyRuleVersion", "policyScopeEpoch",
  "principalId", "projectId",
  "requestDigest", "resourceDigest", "taskDigest", "tenantId", "v",
]);
const LEGACY_REGISTRY_DIRECTORY_PROOF_KEYS = Object.freeze([
  ...DIRECTORY_PROOF_KEYS, "registryLinkageDigest",
].sort(compareCanonicalStrings));
const SCHEDULER_DIRECTORY_PROOF_KEYS = Object.freeze([
  ...DIRECTORY_PROOF_KEYS, "admissionMode",
].sort(compareCanonicalStrings));
const REGISTRY_DIRECTORY_PROOF_KEYS = Object.freeze([
  ...SCHEDULER_DIRECTORY_PROOF_KEYS, "registryLinkageDigest",
].sort(compareCanonicalStrings));

// Match Array.prototype.sort()'s default UTF-16 code-unit ordering so
// canonical key ordering stays byte-compatible with canonicalJson().
function compareCanonicalStrings(left, right) {
  if (typeof left !== "string" || typeof right !== "string") throw reject();
  return left < right ? -1 : left > right ? 1 : 0;
}

function reject() {
  return Object.assign(new Error("Task admission grant rejected."), {
    code: "TASK_ADMISSION_INVALID",
  });
}

function invalidTask(message) {
  return Object.assign(new TypeError(message), { code: "INVALID_TASK" });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireIdentifier(value) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw reject();
  return value;
}

function requireDigest(value) {
  if (typeof value !== "string" || !SHA256.test(value)) throw reject();
  return value;
}

function requirePositiveInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw reject();
  return value;
}

function requireNonNegativeInteger(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw reject();
  return value;
}

function assertNoSecretFields(value, path = "task") {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoSecretFields(value[index], path + "[" + index + "]");
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) {
      throw Object.assign(new TypeError(path + " contains a sensitive field."), {
        code: "SENSITIVE_FIELD_REJECTED",
      });
    }
    assertNoSecretFields(child, path + "." + key);
  }
}

function assertPlainDataObject(value) {
  if (!isRecord(value)) throw invalidTask("Task must be a plain JSON object.");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidTask("Task must be a plain JSON object.");
  }
  const ownKeys = Reflect.ownKeys(value);
  const enumerableKeys = Object.keys(value);
  if (ownKeys.length !== enumerableKeys.length || ownKeys.some(key => typeof key !== "string")) {
    throw invalidTask("Task contains unsupported own properties.");
  }
  for (const key of enumerableKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable ||
        !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      throw invalidTask("Task properties must be enumerable data properties.");
    }
  }
}

export function normalizeTaskForAdmission(task) {
  try {
    assertPlainDataObject(task);
    if (!IDENTIFIER.test(task.taskId ?? "") ||
        !IDENTIFIER.test(task.tenantId ?? "") ||
        !IDENTIFIER.test(task.projectId ?? "") ||
        !TASK_STATES.includes(task.state) ||
        !Number.isSafeInteger(task.version) || task.version < 1 ||
        !Number.isSafeInteger(task.createdAt) || task.createdAt < 1 ||
        !Number.isSafeInteger(task.updatedAt) || task.updatedAt < task.createdAt) {
      throw invalidTask("Task projection is invalid.");
    }

    const normalized = { ...task, agentRound: task.agentRound ?? 0 };
    if (!Number.isSafeInteger(normalized.agentRound) ||
        normalized.agentRound < 0 || normalized.agentRound > 4) {
      throw Object.assign(new TypeError("agentRound must be an integer from zero through four."), {
        code: "INVALID_AGENT_ROUND",
      });
    }

    assertNoSecretFields(normalized);
    const serialized = canonicalJson(normalized);
    if (new TextEncoder().encode(serialized).byteLength > MAX_TASK_BYTES) {
      throw Object.assign(new TypeError("Task exceeds the 32 KiB admission limit."), {
        code: "RECORD_TOO_LARGE",
      });
    }
    return JSON.parse(serialized);
  } catch (error) {
    if (error?.code) throw error;
    throw invalidTask("Task projection is not canonical JSON.");
  }
}

export async function taskAdmissionDigest(task) {
  const normalized = normalizeTaskForAdmission(task);
  return sha256Canonical(normalized);
}


const REGISTRY_LINKAGE_KEYS = Object.freeze([
  "admissionId", "attemptNumber", "claimAssertionJti", "claimGeneration",
  "claimLeaseUntil", "claimPrincipal", "claimRequestId", "environment",
  "linkageVersion", "operationId", "outboxId", "projectId",
  "registryAcceptanceReceiptDigest", "registryOperationDigest", "taskId", "tenantId",
]);

export async function taskRegistryLinkageDigest(value) {
  try {
    if (!isRecord(value) ||
        Object.keys(value).sort(compareCanonicalStrings).join(",") !==
          [...REGISTRY_LINKAGE_KEYS].sort(compareCanonicalStrings).join(",") ||
        value.linkageVersion !== 1 || value.claimPrincipal !== "orchestrator-ledger" ||
        !Number.isSafeInteger(value.attemptNumber) || value.attemptNumber < 1 ||
        !Number.isSafeInteger(value.claimGeneration) || value.claimGeneration < 1 ||
        !Number.isSafeInteger(value.claimLeaseUntil) || value.claimLeaseUntil < 1) throw reject();
    for (const key of ["admissionId", "claimAssertionJti", "claimRequestId", "environment", "operationId", "outboxId", "projectId", "taskId", "tenantId"]) {
      requireIdentifier(value[key]);
    }
    requireDigest(value.registryAcceptanceReceiptDigest);
    requireDigest(value.registryOperationDigest);
    return await sha256Canonical(value);
  } catch {
    throw Object.assign(new TypeError("Registry linkage is invalid."), { code: "TASK_REGISTRY_LINKAGE_INVALID" });
  }
}

export async function taskAdmissionRequestDigest(expected) {
  try {
    if (!isRecord(expected)) throw reject();
    return await sha256Canonical({
      version: 1,
      principalId: requireIdentifier(expected.principalId),
      tenantId: requireIdentifier(expected.tenantId),
      projectId: requireIdentifier(expected.projectId),
      taskId: requireIdentifier(expected.taskId),
      taskDigest: requireDigest(expected.taskDigest),
      action: requireIdentifier(expected.action),
      resourceDigest: requireDigest(expected.resourceDigest),
      idempotencyKeyDigest: requireDigest(expected.idempotencyKeyDigest),
      inputHash: requireDigest(expected.inputHash),
      admissionId: requireIdentifier(expected.admissionId),
      ...(expected.admissionMode !== undefined
        ? (expected.admissionMode === "scheduler_registry" ? { admissionMode: "scheduler_registry" } : (() => { throw reject(); })())
        : {}),
      ...(expected.registryLinkageDigest !== undefined ? { registryLinkageDigest: requireDigest(expected.registryLinkageDigest) } : {}),
    });
  } catch {
    throw reject();
  }
}

export async function taskAdmissionGrantDigest(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_GRANT_BYTES ||
      !/^ad1\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) {
    throw reject();
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function admissionTextDigest(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 ||
      value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) {
    throw reject();
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function taskAdmissionProofDigest(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 3072 ||
      value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) throw reject();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value, expectedLength) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) {
    throw reject();
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value ||
      (expectedLength !== undefined && bytes.byteLength !== expectedLength)) {
    throw reject();
  }
  return bytes;
}

const MAX_KEY_RING_NESTING = 8;
const ALLOWED_JWK_FIELDS = new Set([
  "kty", "crv", "x", "d", "key_ops", "ext", "alg", "use",
]);

function isJsonWhitespace(source, index) {
  const code = source.charCodeAt(index);
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipJsonWhitespace(source, index) {
  while (index < source.length && isJsonWhitespace(source, index)) index += 1;
  return index;
}

function readJsonString(source, index) {
  if (source[index] !== '"') throw reject();
  const start = index;
  index += 1;
  while (index < source.length) {
    const character = source[index];
    if (character === "\\") {
      if (index + 1 >= source.length) throw reject();
      index += 2;
      continue;
    }
    if (character === '"') {
      return { value: JSON.parse(source.slice(start, index + 1)), next: index + 1 };
    }
    if (source.charCodeAt(index) < 0x20) throw reject();
    index += 1;
  }
  throw reject();
}

function isJsonDelimiter(source, index) {
  if (index >= source.length) return true;
  return isJsonWhitespace(source, index) ||
    source[index] === "," || source[index] === "}" || source[index] === "]";
}

function scanUniqueJsonValue(source, index, depth) {
  if (depth > MAX_KEY_RING_NESTING) throw reject();
  index = skipJsonWhitespace(source, index);
  const marker = source[index];

  if (marker === '"') return readJsonString(source, index).next;

  if (marker === "{") {
    index = skipJsonWhitespace(source, index + 1);
    const names = new Set();
    if (source[index] === "}") return index + 1;
    while (index < source.length) {
      if (source[index] !== '"') throw reject();
      const key = readJsonString(source, index);
      if (names.has(key.value)) throw reject();
      names.add(key.value);
      index = skipJsonWhitespace(source, key.next);
      if (source[index] !== ":") throw reject();
      index = scanUniqueJsonValue(source, index + 1, depth + 1);
      index = skipJsonWhitespace(source, index);
      if (source[index] === "}") return index + 1;
      if (source[index] !== ",") throw reject();
      index = skipJsonWhitespace(source, index + 1);
    }
    throw reject();
  }

  if (marker === "[") {
    index = skipJsonWhitespace(source, index + 1);
    if (source[index] === "]") return index + 1;
    while (index < source.length) {
      index = scanUniqueJsonValue(source, index, depth + 1);
      index = skipJsonWhitespace(source, index);
      if (source[index] === "]") return index + 1;
      if (source[index] !== ",") throw reject();
      index = skipJsonWhitespace(source, index + 1);
    }
    throw reject();
  }

  const start = index;
  while (index < source.length && !isJsonDelimiter(source, index)) index += 1;
  if (index === start) throw reject();
  return index;
}

function parseJsonWithUniqueObjectKeys(source) {
  const end = scanUniqueJsonValue(source, 0, 0);
  if (skipJsonWhitespace(source, end) !== source.length) throw reject();
  return JSON.parse(source);
}

function parseKeyRing(keySet, privateKeys) {
  if (typeof keySet !== "string" ||
      new TextEncoder().encode(keySet).byteLength > MAX_KEY_RING_BYTES) throw reject();
  let parsed;
  try {
    parsed = parseJsonWithUniqueObjectKeys(keySet);
  } catch {
    throw reject();
  }
  if (!isRecord(parsed) ||
      (Object.getPrototypeOf(parsed) !== Object.prototype && Object.getPrototypeOf(parsed) !== null)) {
    throw reject();
  }
  const entries = Object.entries(parsed);
  if (entries.length < 1 || entries.length > 4 ||
      entries.some(([kid]) => !KEY_ID.test(kid))) throw reject();
  for (const [, jwk] of entries) validateJwkShape(jwk, privateKeys);
  return parsed;
}
function parseKeyStatusSet(publicKeySet, statusSet, nowMs) {
  const keyRing = parseKeyRing(publicKeySet, false);
  let statuses;
  try {
    statuses = typeof statusSet === "string"
      ? parseJsonWithUniqueObjectKeys(statusSet)
      : statusSet;
  } catch {
    throw reject();
  }
  if (!isRecord(statuses) ||
      (Object.getPrototypeOf(statuses) !== Object.prototype && Object.getPrototypeOf(statuses) !== null)) {
    throw reject();
  }
  const keyIds = Object.keys(keyRing).sort(compareCanonicalStrings);
  const statusIds = Object.keys(statuses).sort(compareCanonicalStrings);
  if (keyIds.length !== statusIds.length ||
      keyIds.some((keyId, index) => keyId !== statusIds[index])) throw reject();

  let activeCount = 0;
  for (const keyId of keyIds) {
    const entry = statuses[keyId];
    if (!isRecord(entry)) throw reject();
    if (entry.status === "active" && Object.keys(entry).length === 1) {
      activeCount += 1;
    } else if (entry.status === "verify_only" &&
        Object.keys(entry).length === 2 &&
        Number.isSafeInteger(entry.verifyOnlyUntil) &&
        entry.verifyOnlyUntil > 0 &&
        entry.verifyOnlyUntil <= nowMs + MAX_KEY_GRACE_MS) {
      // Expired verify-only keys remain represented but cannot verify new grants.
    } else if (entry.status === "revoked" &&
        Object.keys(entry).length === 2 &&
        Number.isSafeInteger(entry.revokedAt) &&
        entry.revokedAt > 0) {
      // Revocation is terminal for new admission consumption.
    } else {
      throw reject();
    }
  }
  if (activeCount !== 1) throw reject();
  return Object.freeze({ keyRing, statuses: Object.freeze({ ...statuses }) });
}

function isAdmissionKeyUsable(status, nowMs) {
  return status?.status === "active" ||
    (status?.status === "verify_only" && status.verifyOnlyUntil > nowMs);
}

export async function taskAdmissionKeysetFingerprint(publicKeySet, statusSet, nowMs = Date.now()) {
  try {
    const policy = parseKeyStatusSet(publicKeySet, statusSet, nowMs);
    return await sha256Canonical({ keyRing: policy.keyRing, statuses: policy.statuses });
  } catch {
    throw reject();
  }
}

function validateJwkShape(jwk, privateKey) {
  if (!isRecord(jwk) || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" ||
      typeof jwk.x !== "string" || !BASE64URL.test(jwk.x) ||
      Object.keys(jwk).some(key => !ALLOWED_JWK_FIELDS.has(key))) throw reject();
  decodeBase64Url(jwk.x, 32);
  if (privateKey) {
    if (typeof jwk.d !== "string" || !BASE64URL.test(jwk.d)) throw reject();
    decodeBase64Url(jwk.d, 32);
  } else if (Object.prototype.hasOwnProperty.call(jwk, "d")) {
    throw reject();
  }
  if (jwk.key_ops !== undefined) {
    const requiredUsage = privateKey ? "sign" : "verify";
    if (!Array.isArray(jwk.key_ops) ||
        jwk.key_ops.length !== 1 ||
        jwk.key_ops[0] !== requiredUsage) throw reject();
  }
  if (jwk.ext !== undefined && typeof jwk.ext !== "boolean") throw reject();
  // JOSE names the Ed25519 signature algorithm "EdDSA"; WebCrypto exports that canonical alg value.
  if (jwk.alg !== undefined && jwk.alg !== "Ed25519" && jwk.alg !== "EdDSA") throw reject();
  if (jwk.use !== undefined && jwk.use !== "sig") throw reject();
}

function validateClaimsInput(expected) {
  if (!isRecord(expected)) throw reject();
  const now = expected.nowMs;
  if (now !== undefined && (!Number.isSafeInteger(now) || now < 1)) throw reject();

  requireIdentifier(expected.principalId);
  requireIdentifier(expected.action);
  requireDigest(expected.resourceDigest);
  requireIdentifier(expected.tenantId);
  requireIdentifier(expected.projectId);
  requireIdentifier(expected.taskId);
  requireDigest(expected.taskDigest);
  requireDigest(expected.idempotencyKeyDigest);
  requireDigest(expected.inputHash);
  requireIdentifier(expected.membershipId);
  requirePositiveInteger(expected.membershipVersion);
  requireNonNegativeInteger(expected.policyScopeEpoch);
  requirePositiveInteger(expected.policyRuleVersion);
  requireIdentifier(expected.policyDecisionId);
  requireIdentifier(expected.admissionId);
  requirePositiveInteger(expected.signerKeysetVersion);
  requireDigest(expected.requestDigest);
  requireDigest(expected.schedulerAssertionDigest);
  requireDigest(expected.directoryReceiptDigest);
  if (expected.registryLinkageDigest !== undefined) requireDigest(expected.registryLinkageDigest);
  if (expected.admissionMode !== undefined && expected.admissionMode !== "scheduler_registry") {
    throw reject();
  }
  if (typeof expected.jti !== "string" || !IDENTIFIER.test(expected.jti) || expected.jti.length < 16) {
    throw reject();
  }
  if (expected.policyRuleResourceDigest !== "*" &&
      expected.policyRuleResourceDigest !== expected.resourceDigest) throw reject();
  requirePositiveInteger(expected.issuedAt);
  requirePositiveInteger(expected.expiresAt);
  if (expected.expiresAt <= expected.issuedAt ||
      expected.expiresAt - expected.issuedAt > MAX_GRANT_LIFETIME_SECONDS) {
    throw reject();
  }
  if (now !== undefined) {
    const nowSeconds = Math.floor(now / 1000);
    if (expected.issuedAt > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
        expected.expiresAt <= nowSeconds) throw reject();
  }
}

function claimsForSigning(expected) {
  validateClaimsInput(expected);
  return {
    v: 1,
    iss: "platform-admission-signer",
    aud: "orchestrator-ledger",
    sub: expected.principalId,
    action: expected.action,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    resourceDigest: expected.resourceDigest,
    taskId: expected.taskId,
    taskDigest: expected.taskDigest,
    idempotencyKeyDigest: expected.idempotencyKeyDigest,
    inputHash: expected.inputHash,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    admissionId: expected.admissionId,
    requestDigest: expected.requestDigest,
    schedulerAssertionDigest: expected.schedulerAssertionDigest,
    signerKeysetVersion: expected.signerKeysetVersion,
    directoryReceiptDigest: expected.directoryReceiptDigest,
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    ...(expected.admissionMode !== undefined
      ? { admissionMode: expected.admissionMode }
      : {}),
    jti: expected.jti,
    iat: expected.issuedAt,
    exp: expected.expiresAt,
  };
}

async function importPrivateKey(jwk) {
  try {
    validateJwkShape(jwk, true);
    return await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
  } catch {
    throw reject();
  }
}

async function importPublicKey(jwk) {
  try {
    validateJwkShape(jwk, false);
    return await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
  } catch {
    throw reject();
  }
}

async function verifySignedAdmissionProof(publicKeySet, token, prefix, issuer, audience, requiredKeys, nowMs) {
  if (typeof token !== "string" || token.length > 3072 ||
      !Number.isSafeInteger(nowMs) || nowMs < 1) throw reject();
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== prefix || !KEY_ID.test(parts[1])) throw reject();
  const keyRing = parseKeyRing(publicKeySet, false);
  const jwk = Object.prototype.hasOwnProperty.call(keyRing, parts[1]) ? keyRing[parts[1]] : null;
  if (!jwk) throw reject();
  const payloadBytes = decodeBase64Url(parts[2]);
  if (payloadBytes.byteLength > 2048) throw reject();
  const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
  const claims = JSON.parse(payloadText);
  if (!isRecord(claims) || canonicalJson(claims) !== payloadText) throw reject();
  const keys = Object.keys(claims).sort(compareCanonicalStrings);
  const expectedKeys = [...requiredKeys].sort(compareCanonicalStrings);
  if (keys.length !== expectedKeys.length ||
      keys.some((key, index) => key !== expectedKeys[index])) throw reject();
  if (claims.v !== 1 || claims.iss !== issuer || claims.aud !== audience) throw reject();
  requireIdentifier(claims.jti);
  if (claims.jti.length < 16) throw reject();
  requirePositiveInteger(claims.iat);
  requirePositiveInteger(claims.exp);
  const nowSeconds = Math.floor(nowMs / 1000);
  if (claims.exp <= nowSeconds ||
      claims.iat > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
      claims.exp <= claims.iat ||
      claims.exp - claims.iat > MAX_GRANT_LIFETIME_SECONDS) throw reject();
  const signature = decodeBase64Url(parts[3], 64);
  const key = await importPublicKey(jwk);
  const valid = await crypto.subtle.verify(
    { name: "Ed25519" }, key, signature,
    new TextEncoder().encode(parts.slice(0, 3).join(".")),
  );
  if (!valid) throw reject();
  return Object.freeze({
    claims: Object.freeze({ ...claims }),
    digest: await taskAdmissionProofDigest(token),
  });
}

export async function verifyPlatformSchedulerAssertion(
  token,
  expected,
  trustedSchedulerPublicKeys,
  nowMs = Date.now(),
  keyPolicy,
) {
  try {
    if (!isRecord(expected) || !Number.isSafeInteger(nowMs) || nowMs < 1) throw reject();
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 4 || parts[0] !== "psa1" || !KEY_ID.test(parts[1])) throw reject();
    if (keyPolicy !== undefined) {
      if (!isRecord(keyPolicy) || keyPolicy.keyStatusSet === undefined) throw reject();
      const trusted = parseKeyStatusSet(
        trustedSchedulerPublicKeys, keyPolicy.keyStatusSet, nowMs,
      );
      if (!isAdmissionKeyUsable(trusted.statuses[parts[1]], nowMs)) throw reject();
    }
    const requestDigest = await taskAdmissionRequestDigest(expected);
    if (expected.requestDigest !== undefined && expected.requestDigest !== requestDigest) throw reject();
    const verified = await verifySignedAdmissionProof(
      trustedSchedulerPublicKeys,
      token,
      "psa1",
      "platform-scheduler",
      "platform-admission-signer",
      SCHEDULER_PROOF_KEYS,
      nowMs,
    );
    const claims = verified.claims;
    if (claims.sub !== "orchestrator-scheduler" ||
        claims.operation !== "issueTaskAdmission" ||
        claims.tenantId !== expected.tenantId ||
        claims.projectId !== expected.projectId ||
        claims.taskId !== expected.taskId ||
        claims.admissionId !== expected.admissionId ||
        claims.requestDigest !== requestDigest) throw reject();
    return Object.freeze({
      claims,
      requestDigest,
      digest: verified.digest,
    });
  } catch {
    throw reject();
  }
}


export async function verifyPlatformAdmissionProofs(proofs, expected) {
  let proofStage = "proof-context";
  try {
    if (!isRecord(proofs) || !isRecord(expected)) throw reject();
    const proofKeys = Object.keys(proofs);
    const allowedProofKeys = new Set([
      "trustedDirectoryPublicKeys", "directoryReceipt", "directoryReceiptDigest",
      "nowMs", "requestDigest", "schedulerAssertion",
      "schedulerAssertionDigest", "trustedSchedulerPublicKeys",
    ]);
    const requiredProofKeys = [
      "trustedDirectoryPublicKeys", "directoryReceipt", "nowMs",
      "schedulerAssertion", "trustedSchedulerPublicKeys",
    ];
    if (proofKeys.some(key => !allowedProofKeys.has(key)) ||
        requiredProofKeys.some(key => !Object.prototype.hasOwnProperty.call(proofs, key))) throw reject();
    proofStage = "keyset-validation";
    const nowMs = proofs.nowMs ?? expected.nowMs;
    if (!Number.isSafeInteger(nowMs) || nowMs < 1) throw reject();
    const schedulerRing = parseKeyRing(proofs.trustedSchedulerPublicKeys, false);
    const directoryRing = parseKeyRing(proofs.trustedDirectoryPublicKeys, false);
    const schedulerMaterial = new Set(Object.values(schedulerRing).map(jwk => jwk.x));
    if (Object.values(directoryRing).some(jwk => schedulerMaterial.has(jwk.x))) throw reject();
    proofStage = "request-digest";
    const requestDigest = await taskAdmissionRequestDigest(expected);
    if (expected.requestDigest !== undefined && expected.requestDigest !== requestDigest) throw reject();
    proofStage = "scheduler-signature";
    const scheduler = await verifySignedAdmissionProof(
      proofs.trustedSchedulerPublicKeys, proofs.schedulerAssertion, "psa1",
      "platform-scheduler", "platform-admission-signer", SCHEDULER_PROOF_KEYS, nowMs,
    );
    proofStage = "directory-signature";
    const directory = await verifySignedAdmissionProof(
      proofs.trustedDirectoryPublicKeys, proofs.directoryReceipt, "pdr1",
      "tenant-directory", "platform-admission-signer",
      expected.admissionMode !== undefined
        ? (expected.admissionMode !== "scheduler_registry"
          ? (() => { throw reject(); })()
          : (expected.registryLinkageDigest !== undefined
            ? REGISTRY_DIRECTORY_PROOF_KEYS
            : SCHEDULER_DIRECTORY_PROOF_KEYS))
        : (expected.registryLinkageDigest !== undefined
          ? LEGACY_REGISTRY_DIRECTORY_PROOF_KEYS
          : DIRECTORY_PROOF_KEYS),
      nowMs,
    );
    proofStage = "proof-digest-binding";
    if ((proofs.requestDigest !== undefined && proofs.requestDigest !== requestDigest) ||
        (proofs.schedulerAssertionDigest !== undefined &&
          proofs.schedulerAssertionDigest !== scheduler.digest) ||
        (proofs.directoryReceiptDigest !== undefined &&
          proofs.directoryReceiptDigest !== directory.digest)) throw reject();
    const s = scheduler.claims;
    const d = directory.claims;
    proofStage = "scheduler-scope-binding";
    if (s.sub !== "orchestrator-scheduler" ||
        s.operation !== "issueTaskAdmission" ||
        s.tenantId !== expected.tenantId ||
        s.projectId !== expected.projectId ||
        s.taskId !== expected.taskId ||
        s.admissionId !== expected.admissionId ||
        s.requestDigest !== requestDigest) throw reject();
    proofStage = "directory-policy-binding";
    if (d.decision !== "allow" ||
        (expected.admissionMode !== undefined && d.admissionMode !== expected.admissionMode) ||
        d.principalId !== expected.principalId ||
        d.tenantId !== expected.tenantId ||
        d.projectId !== expected.projectId ||
        d.action !== expected.action ||
        d.resourceDigest !== expected.resourceDigest ||
        d.taskDigest !== expected.taskDigest ||
        d.requestDigest !== requestDigest ||
        d.membershipId !== expected.membershipId ||
        d.membershipVersion !== expected.membershipVersion ||
        d.policyScopeEpoch !== expected.policyScopeEpoch ||
        d.policyRuleVersion !== expected.policyRuleVersion ||
        d.policyRuleResourceDigest !== expected.policyRuleResourceDigest ||
        d.policyDecisionId !== expected.policyDecisionId ||
        (expected.registryLinkageDigest !== undefined &&
          d.registryLinkageDigest !== expected.registryLinkageDigest)) throw reject();
    proofStage = "proof-expiry-binding";
    if (expected.expiresAt > s.exp || expected.expiresAt > d.exp) throw reject();
    return Object.freeze({
      requestDigest,
      schedulerAssertionDigest: scheduler.digest,
      directoryReceiptDigest: directory.digest,
    });
  } catch {
    const error = reject();
    error.proofStage = proofStage;
    throw error;
  }
}

export async function createTaskAdmissionGrant(privateKeySet, activeKid, expected, proofs) {
  try {
    if (typeof activeKid !== "string" || !KEY_ID.test(activeKid)) throw reject();
    const keyRing = parseKeyRing(privateKeySet, true);
    const keyJwk = Object.prototype.hasOwnProperty.call(keyRing, activeKid) ? keyRing[activeKid] : null;
    if (!keyJwk) throw reject();
    const verifiedProofs = await verifyPlatformAdmissionProofs(proofs, expected);
    const schedulerRing = parseKeyRing(proofs.trustedSchedulerPublicKeys, false);
    const directoryRing = parseKeyRing(proofs.trustedDirectoryPublicKeys, false);
    const proofKeyMaterial = new Set([
      ...Object.values(schedulerRing).map(jwk => jwk.x),
      ...Object.values(directoryRing).map(jwk => jwk.x),
    ]);
    if (proofKeyMaterial.has(keyJwk.x)) throw reject();
    const claims = claimsForSigning({ ...expected, ...verifiedProofs });
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "ad1." + activeKid + "." + payload;
    const key = await importPrivateKey(keyJwk);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
    ));
    const token = signingInput + "." + encodeBase64Url(signature);
    if (token.length > MAX_GRANT_BYTES) throw reject();
    return token;
  } catch {
    throw reject();
  }
}

/**
 * Decode the canonical payload for claim binding only.
 * The returned claims are untrusted until verifyTaskAdmissionGrant succeeds.
 */
export function decodeTaskAdmissionGrantClaims(token) {
  try {
    if (typeof token !== "string" || token.length > MAX_GRANT_BYTES) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "ad1" || !KEY_ID.test(parts[1])) throw reject();
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!isRecord(claims) || canonicalJson(claims) !== payloadText) throw reject();
    const keys = Object.keys(claims).sort(compareCanonicalStrings);
    const expectedKeys = taskAdmissionClaimKeys(claims);
    if (keys.length !== expectedKeys.length ||
        keys.some((key, index) => key !== expectedKeys[index]) ||
        claims.v !== 1 || claims.iss !== "platform-admission-signer" ||
        claims.aud !== "orchestrator-ledger") throw reject();
    validateClaimsInput({
      principalId: claims.sub,
      action: claims.action,
      resourceDigest: claims.resourceDigest,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      taskDigest: claims.taskDigest,
      idempotencyKeyDigest: claims.idempotencyKeyDigest,
      inputHash: claims.inputHash,
      membershipId: claims.membershipId,
      membershipVersion: claims.membershipVersion,
      policyScopeEpoch: claims.policyScopeEpoch,
      policyRuleVersion: claims.policyRuleVersion,
      policyRuleResourceDigest: claims.policyRuleResourceDigest,
      policyDecisionId: claims.policyDecisionId,
      admissionId: claims.admissionId,
      signerKeysetVersion: claims.signerKeysetVersion,
      requestDigest: claims.requestDigest,
      schedulerAssertionDigest: claims.schedulerAssertionDigest,
      directoryReceiptDigest: claims.directoryReceiptDigest,
      ...(claims.registryLinkageDigest !== undefined
        ? { registryLinkageDigest: claims.registryLinkageDigest }
        : {}),
      ...(claims.admissionMode !== undefined
        ? { admissionMode: claims.admissionMode }
        : {}),
      jti: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
    });
    return Object.freeze({ keyId: parts[1], claims: Object.freeze({ ...claims }) });
  } catch {
    throw reject();
  }
}

function verifyExpectedClaims(claims, expected) {
  const expectedClaims = claimsForSigning(expected);
  const expectedKeys = taskAdmissionClaimKeys(expected);
  for (const key of expectedKeys) {
    if (claims[key] !== expectedClaims[key]) throw reject();
  }
}

export async function verifyTaskAdmissionGrant(publicKeySet, token, expected, keyPolicy) {
  try {
    if (typeof token !== "string" || token.length > MAX_GRANT_BYTES) throw reject();
    if (!isRecord(expected) || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) {
      throw reject();
    }
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "ad1" || !KEY_ID.test(parts[1])) throw reject();

    let trustedKeyStatus = null;
    if (keyPolicy !== undefined) {
      if (!isRecord(keyPolicy) ||
          !Number.isSafeInteger(keyPolicy.keysetVersion) || keyPolicy.keysetVersion < 1 ||
          keyPolicy.keyStatusSet === undefined) throw reject();
      trustedKeyStatus = parseKeyStatusSet(publicKeySet, keyPolicy.keyStatusSet, expected.nowMs).statuses;
    }
    const keyRing = parseKeyRing(publicKeySet, false);
    const keyJwk = Object.prototype.hasOwnProperty.call(keyRing, parts[1]) ? keyRing[parts[1]] : null;
    if (!keyJwk) throw reject();

    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!isRecord(claims) || canonicalJson(claims) !== payloadText) throw reject();
    const claimKeys = Object.keys(claims).sort(compareCanonicalStrings);
    const expectedKeys = taskAdmissionClaimKeys(expected);
    if (claimKeys.length !== expectedKeys.length ||
        claimKeys.some((key, index) => key !== expectedKeys[index])) throw reject();
    if (claims.v !== 1 || claims.iss !== "platform-admission-signer" ||
        claims.aud !== "orchestrator-ledger") throw reject();
    requirePositiveInteger(claims.signerKeysetVersion);
    if (keyPolicy !== undefined &&
        (claims.signerKeysetVersion > keyPolicy.keysetVersion ||
         !isAdmissionKeyUsable(trustedKeyStatus[parts[1]], expected.nowMs))) throw reject();

    verifyExpectedClaims(claims, expected);

    const signature = decodeBase64Url(parts[3], 64);
    const key = await importPublicKey(keyJwk);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, key, signature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();

    const nowSeconds = Math.floor(expected.nowMs / 1000);
    if (claims.exp <= nowSeconds ||
        claims.iat > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
        claims.exp <= claims.iat ||
        claims.exp - claims.iat > MAX_GRANT_LIFETIME_SECONDS) throw reject();

    return Object.freeze({ ...claims });
  } catch {
    throw reject();
  }
}


const HUMAN_TASK_ADMISSION_CLAIM_KEYS = Object.freeze([
  "admissionId", "admissionMode", "aud", "exp", "iat", "idempotencyKeyDigest",
  "inputHash", "iss", "jti", "membershipId", "membershipVersion",
  "policyDecisionId", "policyRuleResourceDigest", "policyRuleVersion",
  "policyScopeEpoch", "projectId", "sub", "taskDigest", "taskId", "tenantId", "v",
].sort(compareCanonicalStrings));

function validateHumanTaskAdmissionInput(expected, allowExpired = false) {
  if (!isRecord(expected)) throw reject();
  const nowMs = expected.nowMs;
  if (nowMs !== undefined && (!Number.isSafeInteger(nowMs) || nowMs < 1)) throw reject();
  if (expected.admissionMode !== undefined && expected.admissionMode !== "human_oidc") throw reject();
  if (typeof expected.principalId !== "string" ||
      !/^oidc:v1:[a-f0-9]{64}$/.test(expected.principalId)) throw reject();
  for (const field of ["tenantId", "projectId", "taskId", "membershipId", "policyDecisionId", "admissionId"]) {
    requireIdentifier(expected[field]);
  }
  for (const field of ["taskDigest", "idempotencyKeyDigest", "inputHash"]) requireDigest(expected[field]);
  requirePositiveInteger(expected.membershipVersion);
  requireNonNegativeInteger(expected.policyScopeEpoch);
  requirePositiveInteger(expected.policyRuleVersion);
  if (expected.policyRuleResourceDigest !== "*" && !SHA256.test(expected.policyRuleResourceDigest ?? "")) {
    throw reject();
  }
  if (typeof expected.jti !== "string" || !IDENTIFIER.test(expected.jti) || expected.jti.length < 16) {
    throw reject();
  }
  requirePositiveInteger(expected.issuedAt);
  requirePositiveInteger(expected.expiresAt);
  if (expected.expiresAt <= expected.issuedAt ||
      expected.expiresAt - expected.issuedAt > MAX_GRANT_LIFETIME_SECONDS) throw reject();
  if (nowMs !== undefined) {
    const nowSeconds = Math.floor(nowMs / 1000);
    if (expected.issuedAt > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
        (!allowExpired && expected.expiresAt <= nowSeconds)) throw reject();
  }
}

function humanTaskAdmissionClaimsForSigning(expected, allowExpired = false) {
  validateHumanTaskAdmissionInput(expected, allowExpired);
  return {
    v: 1,
    iss: "tenant-directory",
    aud: "orchestrator-ledger",
    sub: expected.principalId,
    admissionMode: "human_oidc",
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    taskDigest: expected.taskDigest,
    idempotencyKeyDigest: expected.idempotencyKeyDigest,
    inputHash: expected.inputHash,
    membershipId: expected.membershipId,
    membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch,
    policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    admissionId: expected.admissionId,
    jti: expected.jti,
    iat: expected.issuedAt,
    exp: expected.expiresAt,
  };
}

export async function createHumanTaskAdmissionGrant(privateKeySet, activeKid, expected) {
  try {
    if (typeof activeKid !== "string" || !KEY_ID.test(activeKid)) throw reject();
    const keyRing = parseKeyRing(privateKeySet, true);
    const keyJwk = Object.prototype.hasOwnProperty.call(keyRing, activeKid) ? keyRing[activeKid] : null;
    if (!keyJwk) throw reject();
    const claims = humanTaskAdmissionClaimsForSigning(expected);
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "ad1." + activeKid + "." + payload;
    const key = await importPrivateKey(keyJwk);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
    ));
    const token = signingInput + "." + encodeBase64Url(signature);
    if (token.length > MAX_GRANT_BYTES) throw reject();
    return token;
  } catch {
    throw reject();
  }
}

export function decodeHumanTaskAdmissionGrantClaims(token) {
  try {
    if (typeof token !== "string" || token.length > MAX_GRANT_BYTES) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "ad1" || !KEY_ID.test(parts[1])) throw reject();
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!isRecord(claims) || canonicalJson(claims) !== payloadText) throw reject();
    const keys = Object.keys(claims).sort(compareCanonicalStrings);
    if (keys.length !== HUMAN_TASK_ADMISSION_CLAIM_KEYS.length ||
        keys.some((key, index) => key !== HUMAN_TASK_ADMISSION_CLAIM_KEYS[index]) ||
        claims.v !== 1 || claims.iss !== "tenant-directory" ||
        claims.aud !== "orchestrator-ledger" || claims.admissionMode !== "human_oidc") throw reject();
    humanTaskAdmissionClaimsForSigning({
      principalId: claims.sub,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      taskDigest: claims.taskDigest,
      idempotencyKeyDigest: claims.idempotencyKeyDigest,
      inputHash: claims.inputHash,
      membershipId: claims.membershipId,
      membershipVersion: claims.membershipVersion,
      policyScopeEpoch: claims.policyScopeEpoch,
      policyRuleVersion: claims.policyRuleVersion,
      policyRuleResourceDigest: claims.policyRuleResourceDigest,
      policyDecisionId: claims.policyDecisionId,
      admissionId: claims.admissionId,
      jti: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
    });
    return Object.freeze({ keyId: parts[1], claims: Object.freeze({ ...claims }) });
  } catch {
    throw reject();
  }
}

export async function verifyHumanTaskAdmissionGrant(publicKeySet, token, expected) {
  try {
    if (!isRecord(expected) || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) throw reject();
    const decoded = decodeHumanTaskAdmissionGrantClaims(token);
    const allowExpired = expected.allowExpiredForLedgerClockCheck === true;
    const expectedClaims = humanTaskAdmissionClaimsForSigning(expected, allowExpired);
    const actual = decoded.claims;
    for (const key of HUMAN_TASK_ADMISSION_CLAIM_KEYS) {
      if (actual[key] !== expectedClaims[key]) throw reject();
    }
    const keyRing = parseKeyRing(publicKeySet, false);
    const keyJwk = Object.prototype.hasOwnProperty.call(keyRing, decoded.keyId)
      ? keyRing[decoded.keyId]
      : null;
    if (!keyJwk) throw reject();
    const parts = token.split(".");
    const signature = decodeBase64Url(parts[3], 64);
    const key = await importPublicKey(keyJwk);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, key, signature,
      new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();
    const nowSeconds = Math.floor(expected.nowMs / 1000);
    if ((!allowExpired && actual.exp <= nowSeconds) ||
        actual.iat > nowSeconds + MAX_FUTURE_SKEW_SECONDS ||
        actual.exp <= actual.iat ||
        actual.exp - actual.iat > MAX_GRANT_LIFETIME_SECONDS) throw reject();
    return Object.freeze({ ...actual });
  } catch {
    throw reject();
  }
}
