const ISSUER = "tenant-directory-signer-client";
const AUDIENCE = "admission-signer";
const MAX_LIFETIME_SECONDS = 30;
const MAX_KEY_OVERLAP_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CLAIM_FIELDS_V1 = Object.freeze([
  "aud", "exp", "iat", "iss", "jti", "keyId", "messageDigest",
  "op", "projectId", "requestDigest", "startReservationId",
  "sub", "taskId", "tenantId", "v",
]);
const CLAIM_FIELDS_V2 = Object.freeze([
  "aud", "exp", "iat", "iss", "jti", "keyId", "leaseRenewalReservationId",
  "messageDigest", "op", "projectId", "requestDigest", "startReservationId",
  "sub", "taskId", "tenantId", "v",
]);

function reject() {
  return Object.assign(new Error("Tenant Directory signer assertion rejected."), {
    code: "TENANT_DIRECTORY_SIGNER_ASSERTION_REJECTED",
  });
}

function canonicalJson(value) {
  const keys = Object.keys(value).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + JSON.stringify(value[key])).join(",") + "}";
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw reject();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value) throw reject();
  return bytes;
}

function parseKeyRing(keySet, kid) {
  let parsed;
  try {
    parsed = typeof keySet === "string" ? JSON.parse(keySet) : keySet;
  } catch {
    throw reject();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw reject();
  const entries = Object.entries(parsed);
  if (entries.length < 1 || entries.length > 4 || !KEY_ID.test(kid)) throw reject();
  const keys = new Map();
  for (const [keyId, value] of entries) {
    if (!KEY_ID.test(keyId) || typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value)) throw reject();
    keys.set(keyId, Uint8Array.from(value.match(/.{2}/g), pair => Number.parseInt(pair, 16)));
  }
  if (!keys.has(kid)) throw reject();
  return keys;
}

function parseKeyPolicy(policyValue, keys, nowMs) {
  if (policyValue === undefined || policyValue === null || policyValue === "") {
    if (keys.size !== 1) throw reject();
    const [activeKeyId] = keys.keys();
    return {
      activeKeyId,
      accepts(keyId) { return keyId === activeKeyId; },
    };
  }
  let policy;
  try {
    policy = typeof policyValue === "string" ? JSON.parse(policyValue) : policyValue;
  } catch {
    throw reject();
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).sort().join(",") !== "activeKeyId,verifyOnlyUntil" ||
      !KEY_ID.test(policy.activeKeyId ?? "") ||
      !policy.verifyOnlyUntil || typeof policy.verifyOnlyUntil !== "object" ||
      Array.isArray(policy.verifyOnlyUntil)) throw reject();

  const activeKeyId = policy.activeKeyId;
  if (!keys.has(activeKeyId)) throw reject();
  const previousEntries = Object.entries(policy.verifyOnlyUntil);
  if (previousEntries.length > 3 || previousEntries.some(([keyId, verifyUntil]) =>
      !KEY_ID.test(keyId) || keyId === activeKeyId || !keys.has(keyId) ||
      !Number.isSafeInteger(verifyUntil) || verifyUntil < 1 ||
      verifyUntil > nowMs + MAX_KEY_OVERLAP_MS)) throw reject();
  const previous = new Map(previousEntries);
  for (const keyId of keys.keys()) {
    if (keyId !== activeKeyId && !previous.has(keyId)) throw reject();
  }
  return {
    activeKeyId,
    accepts(keyId) {
      if (keyId === activeKeyId) return true;
      const verifyUntil = previous.get(keyId);
      return Number.isSafeInteger(verifyUntil) && nowMs < verifyUntil;
    },
  };
}

function validateExpected(expected) {
  const operations = [
    "provisionExecutionKey",
    "signExecutionPermit",
    "signLeaseRenewalPermit",
    "rewrapExecutionKey",
    "issueTaskAdmissionGrant",
  ];
  if (!expected || !operations.includes(expected.operation) ||
      !IDENTIFIER.test(expected.tenantId ?? "") || !KEY_ID.test(expected.keyId ?? "") ||
      !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) throw reject();

  const leaseRenewalReservationId = expected.leaseRenewalReservationId ?? null;
  if (expected.operation === "provisionExecutionKey") {
    if (expected.projectId !== null || expected.taskId !== null ||
        expected.startReservationId !== null || leaseRenewalReservationId !== null ||
        expected.requestDigest !== null || expected.messageDigest !== null) throw reject();
  } else if (expected.operation === "signExecutionPermit") {
    if (!IDENTIFIER.test(expected.projectId ?? "") || !IDENTIFIER.test(expected.taskId ?? "") ||
        !IDENTIFIER.test(expected.startReservationId ?? "") || leaseRenewalReservationId !== null ||
        !DIGEST.test(expected.requestDigest ?? "") || !DIGEST.test(expected.messageDigest ?? "")) throw reject();
  } else if (expected.operation === "signLeaseRenewalPermit") {
    if (!IDENTIFIER.test(expected.projectId ?? "") || !IDENTIFIER.test(expected.taskId ?? "") ||
        expected.startReservationId !== null || !IDENTIFIER.test(leaseRenewalReservationId ?? "") ||
        !DIGEST.test(expected.requestDigest ?? "") || !DIGEST.test(expected.messageDigest ?? "")) throw reject();
  } else if (expected.operation === "issueTaskAdmissionGrant") {
    if (!IDENTIFIER.test(expected.projectId ?? "") || !IDENTIFIER.test(expected.taskId ?? "") ||
        expected.startReservationId !== null || leaseRenewalReservationId !== null ||
        !DIGEST.test(expected.requestDigest ?? "") || !DIGEST.test(expected.messageDigest ?? "")) throw reject();
  } else {
    if (expected.projectId !== null || expected.taskId !== null ||
        expected.startReservationId !== null || leaseRenewalReservationId !== null ||
        !DIGEST.test(expected.requestDigest ?? "") || !DIGEST.test(expected.messageDigest ?? "")) throw reject();
  }
}

function expectedClaims(expected, version) {
  const claims = {
    tenantId: expected.tenantId,
    keyId: expected.keyId,
    op: expected.operation,
    projectId: expected.projectId ?? null,
    taskId: expected.taskId ?? null,
    startReservationId: expected.startReservationId ?? null,
    requestDigest: expected.requestDigest ?? null,
    messageDigest: expected.messageDigest ?? null,
  };
  if (version === 2) {
    claims.leaseRenewalReservationId = expected.leaseRenewalReservationId;
  }
  return claims;
}

async function signMac(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

async function verifyMac(keyBytes, message, signature) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(message));
}

/**
 * Mint only inside TenantDirectory after it has verified and durably committed
 * the operation-specific authorization reservation.
 */
export async function createTenantDirectorySignerAssertion(keySet, activeKid, expected, keyPolicy) {
  try {
    validateExpected(expected);
    const keys = parseKeyRing(keySet, activeKid);
    const policy = parseKeyPolicy(keyPolicy, keys, expected.nowMs);
    if (policy.activeKeyId !== activeKid) throw reject();
    const version = expected.operation === "signLeaseRenewalPermit" ? 2 : 1;
    const issuedAt = Math.floor(expected.nowMs / 1000);
    const claims = {
      v: version,
      iss: ISSUER,
      aud: AUDIENCE,
      sub: "tenant-directory",
      op: expected.operation,
      tenantId: expected.tenantId,
      keyId: expected.keyId,
      projectId: expected.projectId ?? null,
      taskId: expected.taskId ?? null,
      startReservationId: expected.startReservationId ?? null,
      requestDigest: expected.requestDigest ?? null,
      messageDigest: expected.messageDigest ?? null,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "tds-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    };
    if (version === 2) claims.leaseRenewalReservationId = expected.leaseRenewalReservationId;
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "tds" + version + "." + activeKid + "." + payload;
    const signature = await signMac(keys.get(activeKid), signingInput);
    return signingInput + "." + encodeBase64Url(signature);
  } catch {
    throw reject();
  }
}

/** Verify the signer caller and every operation-specific field. */
export async function verifyTenantDirectorySignerAssertion(keySet, token, expected, keyPolicy) {
  try {
    validateExpected(expected);
    if (typeof token !== "string" || token.length > 4096) throw reject();
    const parts = token.split(".");
    const version = parts[0] === "tds1" ? 1 : parts[0] === "tds2" ? 2 : null;
    const expectedVersion = expected.operation === "signLeaseRenewalPermit" ? 2 : 1;
    if (parts.length !== 4 || version !== expectedVersion || !KEY_ID.test(parts[1])) throw reject();
    const keys = parseKeyRing(keySet, parts[1]);
    const policy = parseKeyPolicy(keyPolicy, keys, expected.nowMs);
    if (!policy.accepts(parts[1])) throw reject();
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
        canonicalJson(claims) !== payloadText) throw reject();
    const names = Object.keys(claims).sort();
    const claimFields = version === 1 ? CLAIM_FIELDS_V1 : CLAIM_FIELDS_V2;
    if (names.length !== claimFields.length || names.some((name, index) => name !== claimFields[index])) throw reject();
    const expectedFields = expectedClaims(expected, version);
    for (const [key, value] of Object.entries(expectedFields)) {
      if (claims[key] !== value) throw reject();
    }
    if (claims.v !== version || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        claims.sub !== "tenant-directory" ||
        typeof claims.jti !== "string" || !/^tds-[A-Za-z0-9_-]{20,64}$/.test(claims.jti) ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();
    const nowSeconds = Math.floor(expected.nowMs / 1000);
    if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
        claims.iat > nowSeconds + 5 || claims.exp < nowSeconds - 5) throw reject();
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 32 ||
        !(await verifyMac(keys.get(parts[1]), parts.slice(0, 3).join("."), signature))) throw reject();
    return Object.freeze({
      ...expectedFields,
      subject: claims.sub,
      operation: claims.op,
      keyId: claims.keyId,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      jti: claims.jti,
    });
  } catch {
    throw reject();
  }
}
