import { canonicalJson } from "./orchestrator-protocol.js";

const ISSUER = "chat-gpt111-worker";
const AUDIENCE = "orchestrator-ledger";
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const BASE_CLAIM_KEYS = ["aud", "exp", "iat", "iss", "jti", "op", "role", "sub", "v"];
const AGENT_CLAIM_KEYS = [...BASE_CLAIM_KEYS, "projectId", "taskId", "tenantId"];
const ORCHESTRATOR_CLAIM_KEYS = [...AGENT_CLAIM_KEYS, "actorId"];
const ORCHESTRATOR_TASK_ADMISSION_CLAIM_KEYS = [...ORCHESTRATOR_CLAIM_KEYS, "admissionEvidence"];
const TASK_ADMISSION_EVIDENCE_KEYS = ["admissionId", "expiresAt", "grantSha256", "idempotencyKeyDigest", "inputHash", "issuedAt", "issuer", "jti", "keyId", "membershipId", "membershipVersion", "policyDecisionId", "policyRuleResourceDigest", "policyRuleVersion", "policyScopeEpoch", "principalId", "projectId", "recheckDecisionId", "recheckedAt", "taskDigest", "taskId", "tenantId"];
const ORCHESTRATOR_OUTBOX_RECEIPT_CLAIM_KEYS = [...ORCHESTRATOR_CLAIM_KEYS, "createdAt", "envelopeSha256", "eventId", "eventType", "idempotencyKey", "leaseGeneration", "schemaVersion"];
const OUTBOX_RECEIPT_CLAIM_KEYS = [
  ...BASE_CLAIM_KEYS,
  "createdAt", "envelopeSha256", "eventId", "eventType", "idempotencyKey",
  "leaseGeneration", "projectId", "schemaVersion", "taskId", "tenantId",
];
const AGENT_OPERATIONS = Object.freeze(["transitionTask", "recordMessage", "claimTask", "advanceAgentRound", "renewLease", "releaseLease", "enqueueOutbox", "appendAuditEvent"]);
const ORCHESTRATOR_SUBJECT = "orchestrator-runtime";
const ORCHESTRATOR_OPERATIONS = Object.freeze(["claimGitHubDelivery", "createTask", "transitionTask", "recordMessage", "claimTask", "advanceAgentRound", "renewLease", "releaseLease", "enqueueOutbox", "claimOutbox", "failOutbox", "completeOutbox", "recordOutboxReceipt", "recordOutboxDeadLetter", "executeOwnerCommand", "appendAuditEvent"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

function reject() {
  return Object.assign(new Error("Worker assertion rejected."), { code: "AUTHENTICATED_WORKER_REQUIRED" });
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) throw reject();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}


function loadKey(keySet, kid) {
  if (typeof keySet !== "string" || keySet.length > 4096 || !KID.test(kid)) throw reject();
  let keys;
  try { keys = JSON.parse(keySet); } catch { throw reject(); }
  if (!keys || typeof keys !== "object" || Array.isArray(keys) ||
      Object.keys(keys).length < 1 || Object.keys(keys).length > 2 ||
      Object.keys(keys).some(key => !KID.test(key))) throw reject();
  const encoded = keys[kid];
  if (typeof encoded !== "string") throw reject();
  const raw = /^[a-f0-9]{64,128}$/.test(encoded)
    ? Uint8Array.from(encoded.match(/.{2}/g), pair => Number.parseInt(pair, 16))
    : decodeBase64Url(encoded);
  if (raw.byteLength < 32 || raw.byteLength > 64) throw reject();
  return raw;
}

function outboxReceiptScope(value) {
  const validIdentifier = field => typeof field === "string" && ID.test(field);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !validIdentifier(value.eventId) || !validIdentifier(value.eventType) ||
      !validIdentifier(value.idempotencyKey) || !validIdentifier(value.taskId) ||
      !validIdentifier(value.tenantId) || !validIdentifier(value.projectId) ||
      !Number.isSafeInteger(value.leaseGeneration) || value.leaseGeneration < 1 ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 1 ||
      value.schemaVersion !== 1 ||
      typeof value.envelopeSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.envelopeSha256)) {
    throw reject();
  }
  return {
    eventId: value.eventId,
    eventType: value.eventType,
    idempotencyKey: value.idempotencyKey,
    taskId: value.taskId,
    tenantId: value.tenantId,
    projectId: value.projectId,
    leaseGeneration: value.leaseGeneration,
    createdAt: value.createdAt,
    schemaVersion: value.schemaVersion,
    envelopeSha256: value.envelopeSha256,
  };
}

function taskAdmissionEvidence(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw reject();
  const keys = Object.keys(value).sort();
  const required = [...TASK_ADMISSION_EVIDENCE_KEYS].sort();
  if (keys.length !== required.length || keys.some((key, index) => key !== required[index])) throw reject();
  if (value.issuer !== "tenant-directory" || !KID.test(value.keyId) ||
      !ID.test(value.jti) || !ID.test(value.admissionId) ||
      !SHA256.test(value.grantSha256) || !ID.test(value.principalId) ||
      !ID.test(value.tenantId) || !ID.test(value.projectId) || !ID.test(value.taskId) ||
      !SHA256.test(value.taskDigest) || !SHA256.test(value.idempotencyKeyDigest) ||
      !SHA256.test(value.inputHash) || !ID.test(value.membershipId) ||
      !Number.isSafeInteger(value.membershipVersion) || value.membershipVersion < 1 ||
      !Number.isSafeInteger(value.policyScopeEpoch) || value.policyScopeEpoch < 0 ||
      !Number.isSafeInteger(value.policyRuleVersion) || value.policyRuleVersion < 1 ||
      !(value.policyRuleResourceDigest === "*" || SHA256.test(value.policyRuleResourceDigest)) ||
      !ID.test(value.policyDecisionId) || !Number.isSafeInteger(value.recheckedAt) || value.recheckedAt < 1 ||
      value.recheckDecisionId !== value.policyDecisionId ||
      !Number.isSafeInteger(value.issuedAt) || value.issuedAt < 1 ||
      !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.issuedAt) throw reject();
  return Object.freeze(Object.fromEntries(TASK_ADMISSION_EVIDENCE_KEYS.map(key => [key, value[key]])));
}

function validClaims(claims, expected) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw reject();
  const isOutboxReceipt = claims.role === "consumer" && claims.op === "recordOutboxReceipt";
  const isOrchestratorOutboxReceipt = claims.role === "orchestrator" && claims.op === "recordOutboxReceipt";
  const isOrchestratorTaskAdmission = claims.role === "orchestrator" && claims.op === "createTask";
  const keys = Object.keys(claims);
  const requiredKeys = isOrchestratorTaskAdmission
    ? ORCHESTRATOR_TASK_ADMISSION_CLAIM_KEYS
    : isOrchestratorOutboxReceipt ? ORCHESTRATOR_OUTBOX_RECEIPT_CLAIM_KEYS
    : claims.role === "orchestrator" ? ORCHESTRATOR_CLAIM_KEYS
    : claims.role === "agent" ? AGENT_CLAIM_KEYS
      : isOutboxReceipt ? OUTBOX_RECEIPT_CLAIM_KEYS : BASE_CLAIM_KEYS;
  if (keys.length !== requiredKeys.length ||
      requiredKeys.some(key => !Object.prototype.hasOwnProperty.call(claims, key))) throw reject();
  if (claims.v !== (claims.role === "orchestrator" ? 4 : claims.role === "agent" || isOutboxReceipt ? 2 : 1) ||
      claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
      claims.sub !== expected.subject || claims.role !== expected.role ||
      claims.op !== expected.operation || !ID.test(claims.sub) ||
      !ID.test(claims.jti) || claims.jti.length < 22 ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();
  if (claims.role === "agent" || claims.role === "orchestrator") {
    if (claims.role === "orchestrator" &&
        (!ID.test(claims.actorId) || claims.actorId !== expected.actorId)) throw reject();
    if (!ID.test(claims.tenantId) || !ID.test(claims.projectId) ||
        !(claims.taskId === null || (typeof claims.taskId === "string" && ID.test(claims.taskId))) ||
        claims.tenantId !== expected.tenantId || claims.projectId !== expected.projectId ||
        claims.taskId !== expected.taskId) throw reject();
    if (isOrchestratorTaskAdmission) {
      const actualEvidence = taskAdmissionEvidence(claims.admissionEvidence);
      if (expected.admissionEvidence !== undefined &&
          canonicalJson(actualEvidence) !== canonicalJson(taskAdmissionEvidence(expected.admissionEvidence))) throw reject();
    } else if (expected.admissionEvidence !== undefined) {
      throw reject();
    }
    if (isOrchestratorOutboxReceipt) {
      const actualScope = outboxReceiptScope(claims);
      const expectedScope = outboxReceiptScope(expected);
      for (const [field, value] of Object.entries(actualScope)) {
        if (value !== expectedScope[field]) throw reject();
      }
    }
  } else if (isOutboxReceipt) {
    const actualScope = outboxReceiptScope(claims);
    const expectedScope = outboxReceiptScope(expected);
    for (const [field, value] of Object.entries(actualScope)) {
      if (value !== expectedScope[field]) throw reject();
    }
  } else if (expected.tenantId !== undefined || expected.projectId !== undefined || expected.taskId !== undefined) {
    throw reject();
  }
  const nowSeconds = Math.floor(expected.nowMs / 1000);
  if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_LIFETIME_SECONDS ||
      claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      claims.exp < nowSeconds - CLOCK_SKEW_SECONDS) throw reject();
}

async function verifyMac(keyBytes, input, signature) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(input));
}


export async function verifyWorkerAssertion(keySet, token, expected) {
  try {
    if (typeof token !== "string" || token.length > 4096 ||
        !expected || !ID.test(expected.subject) || !ID.test(expected.operation) ||
        !["agent", "publisher", "system", "consumer"].includes(expected.role) ||
        !Number.isSafeInteger(expected.nowMs)) throw reject();
    if ((expected.role === "agent" || expected.role === "orchestrator") &&
        (!ID.test(expected.tenantId) || !ID.test(expected.projectId) ||
         !(expected.taskId === null || (typeof expected.taskId === "string" && ID.test(expected.taskId))))) throw reject();
    const isOutboxReceipt = expected.role === "consumer" && expected.operation === "recordOutboxReceipt";
    const isOrchestratorOutboxReceipt = expected.role === "orchestrator" && expected.operation === "recordOutboxReceipt";
    if (isOutboxReceipt || isOrchestratorOutboxReceipt) outboxReceiptScope(expected);
    const expectedVersion = expected.role === "orchestrator" ? "v3" : expected.role === "agent" || isOutboxReceipt ? "v2" : "v1";
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== expectedVersion || !KID.test(parts[1])) throw reject();
    const key = loadKey(keySet, parts[1]);
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (canonicalJson(claims) !== payloadText) throw reject();
    validClaims(claims, expected);
    const supplied = decodeBase64Url(parts[3]);
    if (supplied.byteLength !== 32 || !(await verifyMac(key, parts.slice(0, 3).join("."), supplied))) throw reject();
    return Object.freeze({
      jti: claims.jti, subject: claims.sub, role: claims.role, operation: claims.op,
      kid: parts[1], issuedAt: claims.iat, expiresAt: claims.exp,
      ...(claims.role === "agent" || claims.role === "orchestrator" ? { tenantId: claims.tenantId, projectId: claims.projectId, taskId: claims.taskId } : {}),
      ...(claims.role === "orchestrator" ? { actorId: claims.actorId } : {}),
      ...(isOutboxReceipt || isOrchestratorOutboxReceipt ? outboxReceiptScope(claims) : {}),
    });
  } catch {
    throw reject();
  }
}

/**
 * Mint a short-lived agent capability bound to a tenant/project and, except
 * for candidate discovery, one task. Invoke only after server-side policy checks.
 */
async function createScopedWorkerAssertion(keySet, activeKid, expected) {
  const keyBytes = loadKey(keySet, activeKid);
  const claims = createWorkerAssertionClaims({
    subject: expected.subject,
    role: expected.role,
    operation: expected.operation,
    nowMs: expected.nowMs,
    version: expected.role === "orchestrator" ? 3 : 2,
    scope: {
      tenantId: expected.tenantId,
      projectId: expected.projectId,
      taskId: expected.taskId,
      ...(expected.role === "orchestrator" ? { actorId: expected.actorId } : {}),
      ...(expected.role === "orchestrator" && expected.operation === "recordOutboxReceipt" ? outboxReceiptScope(expected) : {}),
    },
    jti: expected.jti,
  });
  return signWorkerAssertion(keyBytes, activeKid, claims);
}

async function createTaskScopedWorkerAssertion(keySet, activeKid, expected, identity) {
  if (!Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
      !ID.test(expected.tenantId) || !ID.test(expected.projectId) || !KID.test(activeKid) ||
      (identity.role === "orchestrator" && !ID.test(expected.actorId))) throw reject();
  const taskId = expected.taskId ?? null;
  if (!(taskId === null || (typeof taskId === "string" && ID.test(taskId))) ||
      (taskId === null && !["claimTask", "claimGitHubDelivery", "claimOutbox", "failOutbox", "completeOutbox", "recordOutboxDeadLetter"].includes(expected.operation))) throw reject();
  return createScopedWorkerAssertion(keySet, activeKid, {
    subject: identity.subject,
    role: identity.role,
    operation: expected.operation,
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId,
    ...(identity.role === "orchestrator" ? { actorId: expected.actorId } : {}),
    ...(identity.role === "orchestrator" && expected.operation === "recordOutboxReceipt" ? outboxReceiptScope(expected) : {}),
    jti: expected.jti,
    nowMs: expected.nowMs,
  });
}

export async function createAgentWorkerAssertion(keySet, activeKid, expected) {
  try {
    if (!expected || !ID.test(expected.subject) || !AGENT_OPERATIONS.includes(expected.operation)) throw reject();
    return await createTaskScopedWorkerAssertion(keySet, activeKid, expected, {
      subject: expected.subject,
      role: "agent",
    });
  } catch {
    throw reject();
  }
}

/**
 * Mint a task-scoped assertion for the private Orchestrator Runtime only.
 * The signer is deliberately restricted to the explicitly enabled operation set.
 */
function loadEd25519KeySet(keySet, kid, usage) {
  if (typeof keySet !== "string" || new TextEncoder().encode(keySet).byteLength > 4096 ||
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
      (jwk.alg !== undefined && jwk.alg !== "EdDSA") ||
      (jwk.use !== undefined && jwk.use !== "sig") ||
      (jwk.ext !== undefined && jwk.ext !== true)) throw reject();
  return jwk;
}

export async function createOrchestratorWorkerAssertion(privateKeySet, activeKid, expected) {
  try {
    const taskId = expected?.taskId ?? null;
    if (!expected || expected.subject !== ORCHESTRATOR_SUBJECT ||
        !ID.test(expected.actorId) || !ORCHESTRATOR_OPERATIONS.includes(expected.operation) ||
        !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        !ID.test(expected.tenantId) || !ID.test(expected.projectId) ||
        !(taskId === null || (typeof taskId === "string" && ID.test(taskId))) ||
        (taskId === null && !["claimTask", "claimGitHubDelivery", "claimOutbox", "failOutbox", "completeOutbox", "recordOutboxDeadLetter"].includes(expected.operation)) ||
        (expected.jti !== undefined && (!ID.test(expected.jti) || expected.jti.length < 22))) throw reject();
    const eventScope = expected.operation === "recordOutboxReceipt" ? outboxReceiptScope({ ...expected, taskId }) : {};
    const admissionScope = expected.operation === "createTask"
      ? { admissionEvidence: taskAdmissionEvidence(expected.admissionEvidence) }
      : {};
    if (expected.operation !== "createTask" && expected.admissionEvidence !== undefined) throw reject();
    const claims = createWorkerAssertionClaims({
      subject: ORCHESTRATOR_SUBJECT,
      role: "orchestrator",
      operation: expected.operation,
      nowMs: expected.nowMs,
      version: 4,
      scope: {
        tenantId: expected.tenantId,
        projectId: expected.projectId,
        taskId,
        actorId: expected.actorId,
        ...eventScope,
        ...admissionScope,
      },
      jti: expected.jti,
    });
    const jwk = loadEd25519KeySet(privateKeySet, activeKid, "sign");
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "v4." + activeKid + "." + payload;
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, privateKey, new TextEncoder().encode(signingInput),
    ));
    return signingInput + "." + encodeBase64Url(signature);
  } catch {
    throw reject();
  }
}

export async function verifyOrchestratorWorkerAssertion(publicKeySet, token, expected) {
  try {
    if (!expected || expected.subject !== ORCHESTRATOR_SUBJECT ||
        expected.role !== "orchestrator" || !ORCHESTRATOR_OPERATIONS.includes(expected.operation) ||
        !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        !ID.test(expected.actorId) || !ID.test(expected.tenantId) || !ID.test(expected.projectId) ||
        !(expected.taskId === null || (typeof expected.taskId === "string" && ID.test(expected.taskId))) ||
        (expected.taskId === null && !["claimTask", "claimGitHubDelivery", "claimOutbox", "failOutbox", "completeOutbox", "recordOutboxDeadLetter"].includes(expected.operation)) ||
        typeof token !== "string" || new TextEncoder().encode(token).byteLength > 4096) throw reject();
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "v4" || !KID.test(parts[1])) throw reject();
    const jwk = loadEd25519KeySet(publicKeySet, parts[1], "verify");
    const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const payloadBytes = decodeBase64Url(parts[2]);
    if (payloadBytes.byteLength > 2048) throw reject();
    const payloadText = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
    const claims = JSON.parse(payloadText);
    if (canonicalJson(claims) !== payloadText) throw reject();
    validClaims(claims, expected);
    const signature = decodeBase64Url(parts[3]);
    if (signature.byteLength !== 64 || !(await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, signature, new TextEncoder().encode(parts.slice(0, 3).join(".")),
    ))) throw reject();
    return Object.freeze({
      jti: claims.jti,
      subject: claims.sub,
      role: claims.role,
      operation: claims.op,
      kid: parts[1],
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      taskId: claims.taskId,
      actorId: claims.actorId,
      ...(claims.op === "recordOutboxReceipt" ? outboxReceiptScope(claims) : {}),
      ...(claims.op === "createTask" ? { admissionEvidence: taskAdmissionEvidence(claims.admissionEvidence) } : {}),
    });
  } catch {
    throw reject();
  }
}

const SCHEDULED_SIGNER_POLICY = Object.freeze({
  "orchestrator-scheduler": Object.freeze({ system: Object.freeze(["createTask"]) }),
  "orchestrator-outbox-publisher": Object.freeze({
    publisher: Object.freeze(["claimOutbox", "failOutbox", "completeOutbox"]),
  }),
  "orchestrator-outbox-consumer": Object.freeze({
    consumer: Object.freeze(["recordOutboxReceipt"]),
  }),
  "orchestrator-outbox-dlq-archiver": Object.freeze({
    consumer: Object.freeze(["recordOutboxDeadLetter"]),
  }),
});

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function createWorkerAssertionClaims({ subject, role, operation, nowMs, version, scope = {}, jti }) {
  const issuedAt = Math.floor(nowMs / 1000);
  return {
    v: version,
    iss: ISSUER,
    aud: AUDIENCE,
    sub: subject,
    role,
    op: operation,
    iat: issuedAt,
    exp: issuedAt + MAX_LIFETIME_SECONDS,
    jti: jti ?? ("jti-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)))),
    ...scope,
  };
}

async function signWorkerAssertion(keyBytes, activeKid, claims) {
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "v" + claims.v + "." + activeKid + "." + payload;
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
  return signingInput + "." + encodeBase64Url(signature);
}

/**
 * Mint assertions only for fixed principals whose authority comes from the
 * Cloudflare scheduled-event execution path. This deliberately cannot mint
 * agent assertions from MCP arguments or webhook payloads.
 */
export async function createScheduledWorkerAssertion(keySet, activeKid, expected) {
  try {
    if (!expected || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        !ID.test(expected.subject) || !ID.test(expected.operation) || !KID.test(activeKid)) {
      throw reject();
    }
    const permittedOperations = SCHEDULED_SIGNER_POLICY[expected.subject]?.[expected.role];
    if (!permittedOperations || !permittedOperations.includes(expected.operation)) throw reject();
    const keyBytes = loadKey(keySet, activeKid);
    const isOutboxReceipt = expected.role === "consumer" && expected.operation === "recordOutboxReceipt";
    const receiptScope = isOutboxReceipt ? outboxReceiptScope(expected) : {};
    const claims = createWorkerAssertionClaims({
      subject: expected.subject,
      role: expected.role,
      operation: expected.operation,
      nowMs: expected.nowMs,
      version: isOutboxReceipt ? 2 : 1,
      scope: receiptScope,
    });
    return signWorkerAssertion(keyBytes, activeKid, claims);
  } catch {
    throw reject();
  }
}

export function validateWorkerAssertionSigningConfig(keySet, activeKid) {
  try {
    if (typeof activeKid !== "string" || !KID.test(activeKid)) throw reject();
    loadKey(keySet, activeKid);
    return true;
  } catch {
    return false;
  }
}
