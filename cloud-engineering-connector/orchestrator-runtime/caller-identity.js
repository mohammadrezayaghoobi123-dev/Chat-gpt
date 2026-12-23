import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";

const ISSUER = "cloud-engineering-connector";
const AUDIENCE = "orchestrator-runtime";
const MAX_LIFETIME_SECONDS = 60;
const MAX_CLOCK_SKEW_SECONDS = 5;
const MAX_KEY_RING_BYTES = 4096;
const MAX_TOKEN_BYTES = 2048;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CLAIM_KEYS = ["aud", "exp", "iat", "iss", "jti", "op", "requestSha256", "role", "sub", "v"];

const ROLE_OPERATIONS = Object.freeze({
  agent: Object.freeze([
    "claimTask", "transitionTask", "recordMessage", "advanceAgentRound",
    "renewLease", "releaseLease", "enqueueOutbox", "appendAuditEvent",
  ]),
  scheduler: Object.freeze(["createTask"]),
  webhook_ingress: Object.freeze(["claimGitHubDelivery"]),
  outbox_publisher: Object.freeze(["claimOutbox", "failOutbox", "completeOutbox"]),
  outbox_consumer: Object.freeze(["recordOutboxReceipt"]),
  outbox_dlq_archiver: Object.freeze(["recordOutboxDeadLetter"]),
  owner_webhook: Object.freeze(["executeOwnerCommand"]),
});

function reject() {
  return Object.assign(new Error("Runtime caller assertion rejected."), {
    code: "RUNTIME_CALLER_ASSERTION_REJECTED",
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) throw reject();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function loadKey(keySet, kid) {
  if (typeof keySet !== "string" || new TextEncoder().encode(keySet).byteLength > MAX_KEY_RING_BYTES ||
      !KID.test(kid)) throw reject();
  let parsed;
  try { parsed = JSON.parse(keySet); } catch { throw reject(); }
  if (!isRecord(parsed) || Object.keys(parsed).length < 1 || Object.keys(parsed).length > 8 ||
      Object.keys(parsed).some(key => !KID.test(key))) throw reject();
  const encoded = parsed[kid];
  if (typeof encoded !== "string" || !/^[a-f0-9]{64}$/.test(encoded)) throw reject();
  return Uint8Array.from(encoded.match(/.{2}/g), pair => Number.parseInt(pair, 16));
}

function validateRoleOperation(role, operation) {
  if (typeof role !== "string" || !Object.prototype.hasOwnProperty.call(ROLE_OPERATIONS, role) ||
      !ROLE_OPERATIONS[role].includes(operation)) throw reject();
}

function validateExpected(expected) {
  if (!isRecord(expected) || !ID.test(expected.principalId) ||
      !ID.test(expected.operation) || !SHA256.test(expected.requestSha256 ?? "") ||
      !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1) throw reject();
  validateRoleOperation(expected.role, expected.operation);
}

async function sign(keyBytes, input) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input)));
  return encodeBase64Url(signature);
}

async function verify(keyBytes, input, signature) {
  const supplied = decodeBase64Url(signature);
  if (supplied.byteLength !== 32) throw reject();
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("HMAC", key, supplied, new TextEncoder().encode(input));
  if (!valid) throw reject();
}

export async function createRuntimeCallerAssertion(keySet, activeKid, expected) {
  try {
    validateExpected(expected);
    if (!KID.test(activeKid)) throw reject();
    const keyBytes = loadKey(keySet, activeKid);
    const issuedAt = Math.floor(expected.nowMs / 1000);
    const claims = {
      v: 1,
      iss: ISSUER,
      aud: AUDIENCE,
      sub: expected.principalId,
      role: expected.role,
      op: expected.operation,
      requestSha256: expected.requestSha256,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "jti-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "rc1." + activeKid + "." + payload;
    return signingInput + "." + await sign(keyBytes, signingInput);
  } catch {
    throw reject();
  }
}

export async function verifyRuntimeCallerAssertion(keySet, token, expected) {
  try {
    if (!isRecord(expected) || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        !ID.test(expected.operation) || !SHA256.test(expected.requestSha256 ?? "") ||
        typeof token !== "string" || new TextEncoder().encode(token).byteLength > MAX_TOKEN_BYTES) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "rc1" || !KID.test(parts[1])) throw reject();
    const keyBytes = loadKey(keySet, parts[1]);
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 1024) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!isRecord(claims) || canonicalJson(claims) !== payloadText) throw reject();
    const keys = Object.keys(claims);
    if (keys.length !== CLAIM_KEYS.length ||
        CLAIM_KEYS.some(key => !Object.prototype.hasOwnProperty.call(claims, key))) throw reject();
    if (claims.v !== 1 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        claims.op !== expected.operation || claims.requestSha256 !== expected.requestSha256 ||
        !ID.test(claims.sub) || !ID.test(claims.jti) || claims.jti.length < 22 ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();
    validateRoleOperation(claims.role, claims.op);
    const nowSeconds = Math.floor(expected.nowMs / 1000);
    if (claims.exp <= nowSeconds || claims.iat > nowSeconds + MAX_CLOCK_SKEW_SECONDS ||
        claims.exp - claims.iat !== MAX_LIFETIME_SECONDS) throw reject();
    await verify(keyBytes, parts.slice(0, 3).join("."), parts[3]);
    return Object.freeze({
      principalId: claims.sub,
      role: claims.role,
      operation: claims.op,
      requestSha256: claims.requestSha256,
      jti: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      keyId: parts[1],
    });
  } catch {
    throw reject();
  }
}

export async function runtimeRequestDigest(body) {
  try {
    return await sha256Canonical(body);
  } catch {
    throw reject();
  }
}
