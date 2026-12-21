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
    ...allowedKeys,
    "alg", "d", "dp", "dq", "e", "k", "n", "oth", "p", "priv", "pub", "q", "qi", "use", "y",
  ]);
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) ||
      Object.keys(jwk).some(key => !knownJwkMembers.has(key)) ||
      (jwk.alg !== undefined && jwk.alg !== "EdDSA")) {
    throw reject("REGISTRY_ADMISSION_RESERVATION_KEY_INVALID");
  }

  // RFC 8037 defines "EdDSA" as the JOSE alg identifier for Ed25519 keys.
  // Some WebCrypto implementations also materialize optional members for other
  // JWK key types as own properties with value undefined; these are not serialized
  // JWK members and must not make an otherwise exact Ed25519 key fail validation.
  // Remove undefined optional members and alg metadata before importing the key;
  // the algorithm is fixed by the validated OKP/Ed25519 shape below.
  const normalizedJwk = Object.fromEntries(
    Object.entries(jwk).filter(([key, value]) => key !== "alg" && value !== undefined),
  );
  const actualKeys = Object.keys(normalizedJwk).sort((left, right) => left.localeCompare(right, "en"));
  const expectedKeys = [...allowedKeys].sort((left, right) => left.localeCompare(right, "en"));
  const expectedOperation = privateRequired ? "sign" : "verify";
  if (actualKeys.join(",") !== expectedKeys.join(",") ||
      normalizedJwk.kty !== "OKP" || normalizedJwk.crv !== "Ed25519" || normalizedJwk.ext !== true ||
      !Array.isArray(normalizedJwk.key_ops) || normalizedJwk.key_ops.length !== 1 ||
      normalizedJwk.key_ops[0] !== expectedOperation ||
      typeof normalizedJwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(normalizedJwk.x) ||
      (privateRequired &&
        (typeof normalizedJwk.d !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(normalizedJwk.d)))) {
    throw reject("REGISTRY_ADMISSION_RESERVATION_KEY_INVALID");
  }
  return normalizedJwk;
}

export async function createRegistryAdmissionReservationAssertion(privateJwk, kid, claims) {
  if (!KEY_ID.test(kid ?? "")) throw reject("REGISTRY_ADMISSION_RESERVATION_KEY_INVALID");
  const normalizedPrivateJwk = validateJwk(privateJwk, true);
  const nowSeconds = Math.floor(Date.now() / 1000);
  validateClaims(claims, nowSeconds);
  if (claims.exp <= nowSeconds || claims.iat < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
  const key = await crypto.subtle.importKey("jwk", normalizedPrivateJwk, { name: "Ed25519" }, false, ["sign"]);
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "tdra1." + kid + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

async function verifyRegistryAdmissionReservationAssertionWithPolicy(
  assertion, publicKeys, keyStatus, expected, nowMs, allowHistoricalVerifyOnly,
) {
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
    const normalizedPublicJwk = validateJwk(jwk, false);

    const payloadBytes = decodeBase64Url(payload);
    const claimsText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(claimsText);
    if (canonicalJson(claims) !== claimsText) throw reject();
    const nowSeconds = Math.floor(nowMs / 1000);
    validateClaims(claims, nowSeconds, expected);

    const activeStatus = Boolean(
      status && status.status === "active" && Object.keys(status).length === 1,
    );
    const historicalVerifyOnlyStatus = Boolean(
      allowHistoricalVerifyOnly &&
      status && status.status === "verify_only" &&
      Object.keys(status).length === 2 &&
      Number.isSafeInteger(status.verifyOnlyUntil) &&
      status.verifyOnlyUntil > 0 &&
      status.verifyOnlyUntil <= nowMs + MAX_VERIFY_ONLY_GRACE_MS &&
      claims.iat * 1000 <= status.verifyOnlyUntil &&
      nowMs <= status.verifyOnlyUntil
    );
    // A missing live status entry is ambiguous: it may mean retirement, never-trusted,
    // or operator deletion after compromise. Until a reservation-time key snapshot is
    // persisted and verified, historical verification must fail closed on missing status.
    if (!activeStatus && !historicalVerifyOnlyStatus) {
      throw reject();
    }

    const key = await crypto.subtle.importKey("jwk", normalizedPublicJwk, { name: "Ed25519" }, false, ["verify"]);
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

export async function verifyRegistryAdmissionReservationAssertion(
  assertion, publicKeys, keyStatus, expected, nowMs = Date.now(),
) {
  return verifyRegistryAdmissionReservationAssertionWithPolicy(
    assertion, publicKeys, keyStatus, expected, nowMs, false,
  );
}

export async function verifyHistoricalRegistryAdmissionReservationAssertion(
  assertion, publicKeys, keyStatus, expected, reservedAtMs = Date.now(),
) {
  return verifyRegistryAdmissionReservationAssertionWithPolicy(
    assertion, publicKeys, keyStatus, expected, reservedAtMs, true,
  );
}
