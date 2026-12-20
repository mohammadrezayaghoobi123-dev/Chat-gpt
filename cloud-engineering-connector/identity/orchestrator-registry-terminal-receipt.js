import { canonicalJson } from "../orchestrator-protocol.js";

const ISSUER = "orchestrator-ledger";
const AUDIENCE = "tenant-directory";
const SUBJECT = "service:orchestrator-ledger";
const OPERATION = "registryTerminalReceipt";
const PREFIX = "ort1";
const MAX_LIFETIME_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 5;
const MAX_VERIFY_ONLY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const TERMINAL_STATES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const CLAIM_KEYS = Object.freeze([
  "admissionId", "attemptNumber", "aud", "claimAssertionJti", "claimGeneration",
  "claimLeaseUntil", "claimPrincipal", "claimRequestId", "completionReviewDigest",
  "environment", "exp", "iat", "iss", "jti", "operation", "operationId", "outboxId",
  "projectId", "receiptDigest", "registryAcceptanceReceiptDigest", "registryLinkageDigest",
  "registryOperationDigest", "reservationAssertionDigest", "sub", "taskId",
  "taskReceiptDigest", "taskUpdatedAt", "taskVersion", "tenantId", "terminalState", "v",
].sort((left, right) => left.localeCompare(right, "en")));
const EXPECTED_KEYS = Object.freeze(CLAIM_KEYS.filter(key =>
  !["aud", "exp", "iat", "iss", "jti", "operation", "sub", "v"].includes(key)));

function reject(code = "ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_ASSERTION_REJECTED") {
  return Object.assign(
    new Error("Orchestrator Registry terminal receipt assertion rejected."),
    { code },
  );
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw reject();
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value ||
      (expectedLength !== null && bytes.length !== expectedLength)) throw reject();
  return bytes;
}

function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype);
}

function validateClaims(claims, nowSeconds, expected = null, allowExpired = false) {
  if (!isPlainRecord(claims) ||
      Object.keys(claims).sort((left, right) => left.localeCompare(right, "en")).join("\n") !== CLAIM_KEYS.join("\n") ||
      claims.v !== 1 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
      claims.sub !== SUBJECT || claims.operation !== OPERATION ||
      !SHA256.test(claims.receiptDigest ?? "") ||
      !SHA256.test(claims.taskReceiptDigest ?? "") ||
      !SHA256.test(claims.registryAcceptanceReceiptDigest ?? "") ||
      !SHA256.test(claims.registryLinkageDigest ?? "") ||
      !SHA256.test(claims.registryOperationDigest ?? "") ||
      !SHA256.test(claims.reservationAssertionDigest ?? "") ||
      !IDENTIFIER.test(claims.tenantId ?? "") ||
      !IDENTIFIER.test(claims.projectId ?? "") ||
      !IDENTIFIER.test(claims.taskId ?? "") ||
      !IDENTIFIER.test(claims.admissionId ?? "") ||
      !IDENTIFIER.test(claims.operationId ?? "") ||
      !IDENTIFIER.test(claims.outboxId ?? "") ||
      !IDENTIFIER.test(claims.claimRequestId ?? "") ||
      !IDENTIFIER.test(claims.claimAssertionJti ?? "") ||
      claims.claimPrincipal !== "orchestrator-ledger" ||
      !(claims.environment === "staging" || claims.environment === "production") ||
      !Number.isSafeInteger(claims.attemptNumber) || claims.attemptNumber < 1 || claims.attemptNumber > 8 ||
      !Number.isSafeInteger(claims.claimGeneration) || claims.claimGeneration < 1 ||
      !Number.isSafeInteger(claims.claimLeaseUntil) || claims.claimLeaseUntil < 1 ||
      !TERMINAL_STATES.has(claims.terminalState) ||
      !Number.isSafeInteger(claims.taskVersion) || claims.taskVersion < 1 ||
      !Number.isSafeInteger(claims.taskUpdatedAt) || claims.taskUpdatedAt < 1 ||
      !(claims.completionReviewDigest === null || SHA256.test(claims.completionReviewDigest ?? "")) ||
      (claims.terminalState === "COMPLETED" && !SHA256.test(claims.completionReviewDigest ?? "")) ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      (!allowExpired && claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS) ||
      claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
      !IDENTIFIER.test(claims.jti ?? "")) {
    throw reject();
  }

  if (expected !== null) {
    if (!isPlainRecord(expected) ||
        Object.keys(expected).sort((left, right) => left.localeCompare(right, "en")).join("\n") !==
          EXPECTED_KEYS.join("\n")) throw reject();
    for (const key of EXPECTED_KEYS) {
      if (expected[key] !== claims[key]) {
        throw reject("ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_SCOPE_MISMATCH");
      }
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
  if (!isPlainRecord(jwk)) {
    throw reject("ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID");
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
    throw reject("ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID");
  }
}

export async function createOrchestratorRegistryTerminalReceiptAssertion(privateJwk, kid, claims) {
  if (!KEY_ID.test(kid ?? "")) throw reject("ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_KEY_INVALID");
  validateJwk(privateJwk, true);
  const nowSeconds = Math.floor(Date.now() / 1000);
  validateClaims(claims, nowSeconds);
  if (claims.exp <= nowSeconds || claims.iat < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = PREFIX + "." + kid + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

export async function verifyOrchestratorRegistryTerminalReceiptAssertion(
  assertion, publicKeys, keyStatus, expected, nowMs = Date.now(), allowExpired = false,
) {
  try {
    if (!isPlainRecord(expected) || !isPlainRecord(publicKeys) || !isPlainRecord(keyStatus) ||
        typeof assertion !== "string" || assertion.length > 8192 ||
        !Number.isSafeInteger(nowMs) || nowMs < 1) throw reject();
    const parts = assertion.split(".");
    if (parts.length !== 4 || parts[0] !== PREFIX || !KEY_ID.test(parts[1])) throw reject();
    const [prefix, kid, payload, signature] = parts;
    const jwk = publicKeys[kid];
    const status = keyStatus[kid];
    validateJwk(jwk, false);
    if (!isPlainRecord(status)) throw reject();
    const statusKeys = Object.keys(status).sort((left, right) => left.localeCompare(right, "en"));
    const active = status.status === "active" && statusKeys.join(",") === "status";
    const verifyOnly = status.status === "verify_only" &&
      statusKeys.join(",") === "status,verifyOnlyUntil" &&
      Number.isSafeInteger(status.verifyOnlyUntil) && status.verifyOnlyUntil > 0 &&
      status.verifyOnlyUntil <= nowMs + MAX_VERIFY_ONLY_GRACE_MS;
    if (!active && !verifyOnly) throw reject();
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload)));
    validateClaims(claims, Math.floor(nowMs / 1000), expected, allowExpired);
    if (verifyOnly && claims.iat * 1000 > status.verifyOnlyUntil) throw reject();
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, key, decodeBase64Url(signature, 64),
      new TextEncoder().encode(prefix + "." + kid + "." + payload),
    );
    if (!valid) throw reject();
    return { ...claims, keyId: kid };
  } catch (error) {
    if (error?.code?.startsWith("ORCHESTRATOR_REGISTRY_TERMINAL_RECEIPT_")) throw error;
    throw reject();
  }
}
