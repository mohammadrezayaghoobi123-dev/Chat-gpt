import { canonicalJson } from "../orchestrator-protocol.js";

const ISSUER = "chat-gpt111-worker";
const AUDIENCE = "orchestrator-ledger";
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ROLE_OPERATIONS = Object.freeze({
  scheduler: Object.freeze(["prepareRegistryClaimForAdmission", "createScheduledTask"]),
  human_oidc: Object.freeze(["createHumanTask"]),
  tenant_control: Object.freeze(["applyMembershipRevocationFence"]),
});
const BASE_CLAIM_KEYS = [
  "actorId", "actorRole", "aud", "exp", "iat", "iss", "jti",
  "op", "projectId", "role", "sub", "taskId", "tenantId", "v",
].sort(compareKeyNames);
const TENANT_CONTROL_CLAIM_KEYS = [...BASE_CLAIM_KEYS, "transitionId"].sort(compareKeyNames);

function compareKeyNames(left, right) {
  return left.localeCompare(right, "en");
}

function reject() {
  return Object.assign(new Error("Orchestrator Runtime assertion rejected."), {
    code: "ORCHESTRATOR_RUNTIME_ASSERTION_REJECTED",
  });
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
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(decoded) !== value) throw reject();
  return decoded;
}

function validateActor(actorId, actorRole, operation) {
  if (!Object.prototype.hasOwnProperty.call(ROLE_OPERATIONS, actorRole) ||
      !ROLE_OPERATIONS[actorRole].includes(operation) || !ID.test(actorId)) throw reject();
  if (actorRole === "scheduler" && actorId !== "orchestrator-scheduler") throw reject();
  if (actorRole === "human_oidc" && !/^oidc:v1:[a-f0-9]{64}$/.test(actorId)) throw reject();
  if (actorRole === "tenant_control" && actorId !== "tenant-directory-control") throw reject();
}

function loadJwkSet(keySet, kid, usage) {
  if (typeof keySet !== "string" || new TextEncoder().encode(keySet).byteLength > 8192 ||
      !KID.test(kid) || !["sign", "verify"].includes(usage)) throw reject();
  let parsed;
  try { parsed = JSON.parse(keySet); } catch { throw reject(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.keys(parsed).length < 1 || Object.keys(parsed).length > 2 ||
      Object.keys(parsed).some(key => !KID.test(key))) throw reject();
  const jwk = parsed[kid];
  const allowedFields = new Set(["kty", "crv", "x", "d", "key_ops", "ext", "alg", "use"]);
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) ||
      Object.keys(jwk).some(key => !allowedFields.has(key)) ||
      jwk.kty !== "OKP" || jwk.crv !== "Ed25519" ||
      typeof jwk.x !== "string" || !BASE64URL.test(jwk.x) || jwk.x.length !== 43 ||
      (usage === "sign" && (typeof jwk.d !== "string" || !BASE64URL.test(jwk.d) || jwk.d.length !== 43)) ||
      (usage === "verify" && Object.prototype.hasOwnProperty.call(jwk, "d")) ||
      (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== usage)) ||
      (jwk.alg !== undefined && jwk.alg !== "EdDSA" && jwk.alg !== "Ed25519") ||
      (jwk.use !== undefined && jwk.use !== "sig") ||
      (jwk.ext !== undefined && jwk.ext !== true)) throw reject();
  return jwk;
}

function validateScope(expected) {
  const tenantControl = expected?.operation === "applyMembershipRevocationFence";
  if (!expected || expected.subject !== "orchestrator-runtime" ||
      !ID.test(expected.operation) || !ID.test(expected.tenantId) ||
      (tenantControl
        ? (expected.actorRole !== "tenant_control" || expected.projectId !== null ||
           expected.taskId !== null || !ID.test(expected.transitionId))
        : (!ID.test(expected.projectId) || !ID.test(expected.taskId) ||
           expected.transitionId !== undefined)) ||
      !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
      (expected.jti !== undefined && (typeof expected.jti !== "string" || !ID.test(expected.jti) || expected.jti.length < 22))) {
    throw reject();
  }
  validateActor(expected.actorId, expected.actorRole, expected.operation);
}

export async function createOrchestratorWorkerAssertion(privateKeySet, activeKid, expected) {
  try {
    validateScope(expected);
    if (!KID.test(activeKid)) throw reject();
    const jwk = loadJwkSet(privateKeySet, activeKid, "sign");
    const issuedAt = Math.floor(expected.nowMs / 1000);
    const claims = {
      v: 5,
      iss: ISSUER,
      aud: AUDIENCE,
      sub: "orchestrator-runtime",
      role: "orchestrator",
      op: expected.operation,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: expected.jti,
      actorId: expected.actorId,
      actorRole: expected.actorRole,
      tenantId: expected.tenantId,
      projectId: expected.projectId,
      taskId: expected.taskId,
      ...(expected.operation === "applyMembershipRevocationFence"
        ? { transitionId: expected.transitionId }
        : {}),
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "v5." + activeKid + "." + payload;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
    ));
    const token = signingInput + "." + encodeBase64Url(signature);
    if (new TextEncoder().encode(token).byteLength > 4096) throw reject();
    return token;
  } catch {
    throw reject();
  }
}

export async function verifyOrchestratorWorkerAssertion(publicKeySet, token, expected) {
  try {
    validateScope(expected);
    if (expected.role !== "orchestrator" ||
        typeof token !== "string" || new TextEncoder().encode(token).byteLength > 4096) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "v5" || !KID.test(parts[1])) throw reject();
    const jwk = loadJwkSet(publicKeySet, parts[1], "verify");
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
        canonicalJson(claims) !== payloadText) throw reject();
    const keys = Object.keys(claims).sort(compareKeyNames);
    const requiredClaimKeys = expected.operation === "applyMembershipRevocationFence"
      ? TENANT_CONTROL_CLAIM_KEYS
      : BASE_CLAIM_KEYS;
    if (keys.length !== requiredClaimKeys.length ||
        keys.some((key, index) => key !== requiredClaimKeys[index]) ||
        claims.v !== 5 || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        claims.sub !== "orchestrator-runtime" || claims.role !== "orchestrator" ||
        claims.op !== expected.operation || claims.actorId !== expected.actorId ||
        claims.actorRole !== expected.actorRole || !ID.test(claims.jti) || claims.jti.length < 22 ||
        (expected.jti !== undefined && claims.jti !== expected.jti) ||
        claims.tenantId !== expected.tenantId || claims.projectId !== expected.projectId ||
        claims.taskId !== expected.taskId ||
        (expected.operation === "applyMembershipRevocationFence" &&
         claims.transitionId !== expected.transitionId) ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();
    const nowSeconds = Math.floor(expected.nowMs / 1000);
    if (claims.exp <= nowSeconds || claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
        claims.exp - claims.iat !== MAX_LIFETIME_SECONDS) throw reject();
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 64) throw reject();
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" }, key, signature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    );
    if (!valid) throw reject();
    return Object.freeze({
      jti: claims.jti,
      subject: claims.sub,
      role: claims.role,
      operation: claims.op,
      kid: parts[1],
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      actorId: claims.actorId,
      actorRole: claims.actorRole,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      ...(claims.transitionId === undefined ? {} : { transitionId: claims.transitionId }),
    });
  } catch {
    throw reject();
  }
}
