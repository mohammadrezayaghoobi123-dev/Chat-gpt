import { canonicalJson, compareCanonicalStrings, sha256Canonical } from "../orchestrator-protocol.js";

const ISSUER = "master-brain-registry-terminal-attestor";
const AUDIENCE = "tenant-directory-and-registry";
const SUBJECT = "service:registry-terminal-attestor";
const OPERATION = "attestRegistryTerminalization";
const PREFIX = "rta1";
const MAX_LIFETIME_SECONDS = 900;
const MAX_VERIFY_ONLY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CLAIM_KEYS = [
  "admissionId", "attemptNumber", "aud", "directoryAcceptanceDigest",
  "directoryAcceptanceEventId", "environment", "exp", "iat", "iss", "jti",
  "ledgerReceiptDigest", "operation", "operationId", "outboxId", "projectId",
  "registryLinkageDigest", "terminalState", "sub", "taskId", "tenantId", "v",
].sort(compareCanonicalStrings);

function reject(code = "REGISTRY_TERMINAL_ATTESTATION_REJECTED") {
  return Object.assign(new Error("Registry Terminal Attestation rejected."), { code });
}

function keyInvalid() {
  return reject("REGISTRY_TERMINAL_ATTESTATION_KEY_INVALID");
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
      (expectedLength !== null && bytes.byteLength !== expectedLength)) {
    bytes.fill(0);
    throw reject();
  }
  return bytes;
}

function validateJwk(jwk, privateRequired) {
  const keys = privateRequired
    ? ["crv", "d", "ext", "key_ops", "kty", "x"]
    : ["crv", "ext", "key_ops", "kty", "x"];
  const operation = privateRequired ? "sign" : "verify";
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) ||
      Object.getPrototypeOf(jwk) !== Object.prototype ||
      Object.keys(jwk).sort(compareCanonicalStrings).join("\n") !== keys.join("\n") ||
      jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.ext !== true ||
      !Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== operation ||
      typeof jwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.x) ||
      (privateRequired && (typeof jwk.d !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(jwk.d)))) {
    throw keyInvalid();
  }
}

function validateClaims(claims, nowSeconds) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
      Object.getPrototypeOf(claims) !== Object.prototype ||
      Object.keys(claims).sort(compareCanonicalStrings).join("\n") !== CLAIM_KEYS.join("\n") ||
      claims.v !== 1 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
      claims.sub !== SUBJECT || claims.operation !== OPERATION ||
      !IDENTIFIER.test(claims.admissionId ?? "") ||
      !IDENTIFIER.test(claims.tenantId ?? "") ||
      !IDENTIFIER.test(claims.projectId ?? "") ||
      !IDENTIFIER.test(claims.taskId ?? "") ||
      !/^op-[a-f0-9]{64}$/.test(claims.operationId ?? "") ||
      !IDENTIFIER.test(claims.outboxId ?? "") ||
      !IDENTIFIER.test(claims.directoryAcceptanceEventId ?? "") ||
      !(claims.environment === "staging" || claims.environment === "production") ||
      !Number.isSafeInteger(claims.attemptNumber) || claims.attemptNumber < 1 || claims.attemptNumber > 8 ||
      claims.terminalState !== "COMPLETED" ||
      !SHA256.test(claims.ledgerReceiptDigest ?? "") ||
      !SHA256.test(claims.directoryAcceptanceDigest ?? "") ||
      !SHA256.test(claims.registryLinkageDigest ?? "") ||
      !IDENTIFIER.test(claims.jti ?? "") ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
      claims.iat > nowSeconds + 5 ||
      claims.exp <= nowSeconds - 5 ||
      claims.exp <= claims.iat ||
      claims.exp - claims.iat > MAX_LIFETIME_SECONDS) {
    throw reject();
  }
}

function parseRecord(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) return null;
  return value;
}

function validateStatus(status, nowMs) {
  if (!status || typeof status !== "object" || Array.isArray(status) ||
      Object.getPrototypeOf(status) !== Object.prototype ||
      typeof status.status !== "string") return false;
  const keys = Object.keys(status).sort(compareCanonicalStrings).join(",");
  if (status.status === "active") return keys === "status";
  if (status.status === "verify_only") {
    return keys === "status,verifyOnlyUntil" &&
      Number.isSafeInteger(status.verifyOnlyUntil) &&
      status.verifyOnlyUntil > 0 &&
      status.verifyOnlyUntil <= nowMs + MAX_VERIFY_ONLY_GRACE_MS;
  }
  if (status.status === "revoked") {
    return keys === "revokedAt,status" &&
      Number.isSafeInteger(status.revokedAt) && status.revokedAt > 0;
  }
  return false;
}

export async function registryTerminalDirectoryAcceptanceDigest(receipt) {
  const acceptanceEventId = receipt?.acceptanceEventId ?? receipt?.eventId;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      Object.getPrototypeOf(receipt) !== Object.prototype ||
      !IDENTIFIER.test(receipt.tenantId ?? "") ||
      !IDENTIFIER.test(receipt.projectId ?? "") ||
      !IDENTIFIER.test(receipt.taskId ?? "") ||
      !/^op-[a-f0-9]{64}$/.test(receipt.operationId ?? "") ||
      !IDENTIFIER.test(receipt.acceptanceId ?? "") ||
      !IDENTIFIER.test(acceptanceEventId ?? "") ||
      !(receipt.environment === "staging" || receipt.environment === "production") ||
      !SHA256.test(receipt.requestDigest ?? "") ||
      !IDENTIFIER.test(receipt.operationType ?? "") ||
      !IDENTIFIER.test(receipt.schedulerNamespace ?? "") ||
      !IDENTIFIER.test(receipt.scheduledWindow ?? "")) {
    throw reject();
  }
  // Hash only immutable acceptance-root/event fields. Outbox state, attempt,
  // and latest event revision change during the terminal ACK saga and must not
  // mutate the acceptance digest that the Attestor signed before ACK.
  return sha256Canonical({
    v: 1,
    acceptanceId: receipt.acceptanceId,
    acceptanceEventId,
    environment: receipt.environment,
    operationId: receipt.operationId,
    operationType: receipt.operationType,
    projectId: receipt.projectId,
    requestDigest: receipt.requestDigest,
    scheduledWindow: receipt.scheduledWindow,
    schedulerNamespace: receipt.schedulerNamespace,
    taskId: receipt.taskId,
    tenantId: receipt.tenantId,
  });
}

export async function createRegistryTerminalAttestation(privateJwk, kid, claims) {
  if (!KEY_ID.test(kid ?? "")) throw keyInvalid();
  validateJwk(privateJwk, true);
  const nowSeconds = Math.floor(Date.now() / 1000);
  validateClaims(claims, nowSeconds);
  if (claims.exp <= nowSeconds || claims.iat > nowSeconds + 5) throw reject();

  const key = await crypto.subtle.importKey(
    "jwk", privateJwk, { name: "Ed25519" }, false, ["sign"],
  );
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = PREFIX + "." + kid + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

export async function verifyRegistryTerminalAttestation(
  assertion, publicKeysValue, keyStatusValue, expected, nowMs = Date.now(),
) {
  try {
    const publicKeys = parseRecord(publicKeysValue);
    const keyStatus = parseRecord(keyStatusValue);
    if (!expected || typeof expected !== "object" || Array.isArray(expected) ||
        Object.getPrototypeOf(expected) !== Object.prototype ||
        Object.keys(expected).length === 0 ||
        Object.keys(expected).some(key =>
          !CLAIM_KEYS.includes(key) ||
          ["v", "iss", "aud", "sub", "operation", "jti", "iat", "exp"].includes(key)) ||
        typeof assertion !== "string" || assertion.length < 1 || assertion.length > 8192 ||
        !publicKeys || !keyStatus || !Number.isSafeInteger(nowMs) || nowMs < 1) {
      throw reject();
    }

    const keyIds = Object.keys(publicKeys).sort(compareCanonicalStrings);
    const statusIds = Object.keys(keyStatus).sort(compareCanonicalStrings);
    if (keyIds.length < 1 || keyIds.length > 4 ||
        keyIds.length !== statusIds.length ||
        keyIds.some((keyId, index) => keyId !== statusIds[index]) ||
        keyIds.some(keyId => !KEY_ID.test(keyId))) throw reject();

    let activeCount = 0;
    for (const keyId of keyIds) {
      validateJwk(publicKeys[keyId], false);
      if (!validateStatus(keyStatus[keyId], nowMs)) throw reject();
      if (keyStatus[keyId].status === "active") activeCount += 1;
    }
    if (activeCount !== 1) throw reject();

    const parts = assertion.split(".");
    if (parts.length !== 4 || parts[0] !== PREFIX || !KEY_ID.test(parts[1])) throw reject();
    const [, kid, payload, signature] = parts;
    const jwk = publicKeys[kid];
    const status = keyStatus[kid];
    if (!jwk || !status || status.status === "revoked") throw reject();

    const payloadBytes = decodeBase64Url(payload);
    const claimsText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(claimsText);
    if (canonicalJson(claims) !== claimsText) throw reject();
    const nowSeconds = Math.floor(nowMs / 1000);
    validateClaims(claims, nowSeconds);

    if (status.status === "verify_only" &&
        (status.verifyOnlyUntil <= nowMs ||
         status.verifyOnlyUntil > nowMs + MAX_VERIFY_ONLY_GRACE_MS ||
         claims.iat * 1000 > status.verifyOnlyUntil)) throw reject();

    for (const [key, value] of Object.entries(expected)) {
      if (claims[key] !== value) {
        throw reject("REGISTRY_TERMINAL_ATTESTATION_SCOPE_MISMATCH");
      }
    }

    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "Ed25519" }, false, ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      decodeBase64Url(signature, 64),
      new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!verified) throw reject();
    return Object.freeze({ ...claims, keyId: kid });
  } catch (error) {
    if (error?.code?.startsWith("REGISTRY_TERMINAL_ATTESTATION_")) throw error;
    throw reject();
  }
}
