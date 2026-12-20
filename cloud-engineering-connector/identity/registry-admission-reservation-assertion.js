import { canonicalJson } from "../orchestrator-protocol.js";

const ISSUER = "platform-admission-directory-signer";
const AUDIENCE = "tenant-directory";
const SUBJECT = "service:platform-admission-directory-signer";
const OPERATION = "reserveRegistryAdmission";
const MAX_LIFETIME_SECONDS = 30;
const CLOCK_SKEW_SECONDS = 5;
const MAX_VERIFY_ONLY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CLAIM_KEYS = Object.freeze([
  "admissionId", "aud", "claimAssertionJti", "claimGeneration", "claimLeaseUntil",
  "claimPrincipal", "claimRequestId", "exp", "iat", "iss", "jti", "operation",
  "operationId", "outboxId", "projectId", "registryAcceptanceReceiptDigest",
  "registryLinkageDigest", "registryOperationDigest", "sub", "taskId", "tenantId",
  "attemptNumber", "environment", "v",
].sort((left, right) => left.localeCompare(right, "en")));

function reject(code = "REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED") {
  return Object.assign(new Error("Registry Admission Reservation assertion rejected."), { code });
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw reject();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value || (expectedLength !== null && bytes.length !== expectedLength)) throw reject();
  return bytes;
}

function validateClaims(claims, nowSeconds, expected = null) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
      Object.keys(claims).sort((left, right) => left.localeCompare(right, "en")).join("\n") !== CLAIM_KEYS.join("\n") ||
      claims.v !== 1 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
      claims.sub !== SUBJECT || claims.operation !== OPERATION ||
      !IDENTIFIER.test(claims.admissionId ?? "") ||
      !IDENTIFIER.test(claims.tenantId ?? "") ||
      !IDENTIFIER.test(claims.projectId ?? "") ||
      !IDENTIFIER.test(claims.taskId ?? "") ||
      !IDENTIFIER.test(claims.operationId ?? "") ||
      !IDENTIFIER.test(claims.outboxId ?? "") ||
      !IDENTIFIER.test(claims.claimRequestId ?? "") ||
      !IDENTIFIER.test(claims.claimAssertionJti ?? "") ||
      claims.claimPrincipal !== "orchestrator-ledger" ||
      !(claims.environment === "staging" || claims.environment === "production") ||
      !Number.isSafeInteger(claims.attemptNumber) || claims.attemptNumber < 1 || claims.attemptNumber > 8 ||
      !Number.isSafeInteger(claims.claimGeneration) || claims.claimGeneration < 1 ||
      !Number.isSafeInteger(claims.claimLeaseUntil) || claims.claimLeaseUntil <= nowSeconds * 1000 ||
      !SHA256.test(claims.registryOperationDigest ?? "") ||
      !SHA256.test(claims.registryAcceptanceReceiptDigest ?? "") ||
      !SHA256.test(claims.registryLinkageDigest ?? "") ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS ||
      claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
      !IDENTIFIER.test(claims.jti ?? "")) throw reject();

  if (expected) {
    const metadataKeys = new Set(["iat", "exp", "jti", "iss", "aud", "sub", "operation", "v"]);
    for (const [key, value] of Object.entries(expected)) {
      if (!CLAIM_KEYS.includes(key) || metadataKeys.has(key)) throw reject();
      if (value !== claims[key]) throw reject("REGISTRY_ADMISSION_RESERVATION_SCOPE_MISMATCH");
    }
  }
}

function validateJwk(jwk, privateRequired) {
  const allowedKeys = privateRequired
    ? ["crv", "d", "ext", "key_ops", "kty", "x"]
    : ["crv", "ext", "key_ops", "kty", "x"];
  const knownJwkMembers = new Set([
    "alg", "crv", "d", "dp", "dq", "e", "ext", "key_ops", "kid",
    "k", "kty", "n", "oth", "p", "q", "qi", "use", "x",
    "pub", "priv", "x5c", "x5t", "x5t#S256", "x5u", "y",
  ]);
  const expectedOperation = privateRequired ? "sign" : "verify";
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) ||
      Object.getPrototypeOf(jwk) !== Object.prototype) {
    throw reject("REGISTRY_ADMISSION_RESERVATION_KEY_INVALID");
  }
  const ownKeys = Object.keys(jwk);
  const definedKeys = ownKeys
    .filter(key => jwk[key] !== undefined && key !== "alg")
    .sort((left, right) => left.localeCompare(right, "en"));
  if (ownKeys.some(key => !knownJwkMembers.has(key)) ||
      (jwk.alg !== undefined && jwk.alg !== "EdDSA") ||
      definedKeys.join(",") !== allowedKeys.join(",") ||
      jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.ext !== true ||
      !Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== expectedOperation ||
      typeof jwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) ||
      (privateRequired && (typeof jwk.d !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.d)))) {
    throw reject("REGISTRY_ADMISSION_RESERVATION_KEY_INVALID");
  }
}

export async function createRegistryAdmissionReservationAssertion(privateJwk, kid, claims) {
  if (!KEY_ID.test(kid ?? "")) throw reject("REGISTRY_ADMISSION_RESERVATION_KEY_INVALID");
  validateJwk(privateJwk, true);
  const nowSeconds = Math.floor(Date.now() / 1000);
  validateClaims(claims, nowSeconds);
  if (claims.exp <= nowSeconds || claims.iat < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "tdra1." + kid + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

export async function verifyRegistryAdmissionReservationAssertion(assertion, publicKeys, keyStatus, expected, nowMs = Date.now()) {
  try {
    if (!expected || typeof expected !== "object" || Array.isArray(expected) ||
        Object.keys(expected).length === 0 ||
        Object.getPrototypeOf(expected) !== Object.prototype ||
        typeof assertion !== "string" || assertion.length > 8192 ||
        !publicKeys || typeof publicKeys !== "object" || Array.isArray(publicKeys) ||
        !keyStatus || typeof keyStatus !== "object" || Array.isArray(keyStatus) ||
        !Number.isSafeInteger(nowMs) || nowMs < 1) throw reject();
    const parts = assertion.split(".");
    if (parts.length !== 4 || parts[0] !== "tdra1" || !KEY_ID.test(parts[1])) throw reject();
    const [prefix, kid, payload, signature] = parts;
    const jwk = publicKeys[kid];
    const status = keyStatus[kid];
    validateJwk(jwk, false);
    const activeStatus = status?.status === "active" && Object.keys(status).length === 1;
    const verifyOnlyStatus = status?.status === "verify_only" &&
      Object.keys(status).length === 2 &&
      Number.isSafeInteger(status.verifyOnlyUntil) &&
      status.verifyOnlyUntil > nowMs;
    if (!activeStatus && !verifyOnlyStatus) throw reject();
    const payloadBytes = decodeBase64Url(payload);
    const claimsText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(claimsText);
    if (canonicalJson(claims) !== claimsText) throw reject();
    const nowSeconds = Math.floor(nowMs / 1000);
    validateClaims(claims, nowSeconds, expected);
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const verified = await crypto.subtle.verify(
      { name: "Ed25519" }, key, decodeBase64Url(signature, 64),
      new TextEncoder().encode(prefix + "." + kid + "." + payload),
    );
    if (!verified) throw reject();
    return Object.freeze({ ...claims, keyId: kid });
  } catch (error) {
    if (error?.code?.startsWith("REGISTRY_ADMISSION_RESERVATION_")) throw error;
    throw reject();
  }
}


export async function verifyHistoricalRegistryAdmissionReservationAssertion(
  assertion, publicKeys, keyStatus, expected, reservedAtMs = Date.now(),
) {
  try {
    if (!expected || typeof expected !== "object" || Array.isArray(expected) ||
        Object.keys(expected).length === 0 ||
        Object.getPrototypeOf(expected) !== Object.prototype ||
        typeof assertion !== "string" || assertion.length > 8192 ||
        !publicKeys || typeof publicKeys !== "object" || Array.isArray(publicKeys) ||
        !keyStatus || typeof keyStatus !== "object" || Array.isArray(keyStatus) ||
        !Number.isSafeInteger(reservedAtMs) || reservedAtMs < 1) throw reject();
    const parts = assertion.split(".");
    if (parts.length !== 4 || parts[0] !== "tdra1" || !KEY_ID.test(parts[1])) throw reject();
    const [prefix, kid, payload, signature] = parts;
    const jwk = publicKeys[kid];
    const status = keyStatus[kid];
    validateJwk(jwk, false);
    const payloadBytes = decodeBase64Url(payload);
    const claimsText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(claimsText);
    if (canonicalJson(claims) !== claimsText) throw reject();
    validateClaims(claims, Math.floor(reservedAtMs / 1000), expected);
    const activeStatus = Boolean(
      status && status.status === "active" && Object.keys(status).length === 1,
    );
    const historicalVerifyOnlyStatus = Boolean(
      status && status.status === "verify_only" &&
      Object.keys(status).length === 2 &&
      Number.isSafeInteger(status.verifyOnlyUntil) &&
      status.verifyOnlyUntil > 0 &&
      status.verifyOnlyUntil <= Date.now() + MAX_VERIFY_ONLY_GRACE_MS &&
      claims.iat * 1000 <= status.verifyOnlyUntil &&
      reservedAtMs <= status.verifyOnlyUntil
    );
    if (!activeStatus && !historicalVerifyOnlyStatus) throw reject();
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const verified = await crypto.subtle.verify(
      { name: "Ed25519" }, key, decodeBase64Url(signature, 64),
      new TextEncoder().encode(prefix + "." + kid + "." + payload),
    );
    if (!verified) throw reject();
    return Object.freeze({ ...claims, keyId: kid });
  } catch (error) {
    if (error?.code?.startsWith("REGISTRY_ADMISSION_RESERVATION_")) throw error;
    throw reject();
  }
}
