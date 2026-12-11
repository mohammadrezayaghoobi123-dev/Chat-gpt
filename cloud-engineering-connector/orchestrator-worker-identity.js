import { canonicalJson } from "./orchestrator-protocol.js";

const ISSUER = "chat-gpt111-worker";
const AUDIENCE = "orchestrator-ledger";
const MAX_LIFETIME_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const BASE_CLAIM_KEYS = ["aud", "exp", "iat", "iss", "jti", "op", "role", "sub", "v"];
const compareClaimKeys = (left, right) => left.localeCompare(right, "en");
const AGENT_CLAIM_KEYS = [...BASE_CLAIM_KEYS, "projectId", "taskId", "tenantId"].sort(compareClaimKeys);
const RESERVATION_AGENT_CLAIM_KEYS = [...AGENT_CLAIM_KEYS, "requestDigest"].sort(compareClaimKeys);
const LEASE_RENEWAL_RESERVATION_AGENT_CLAIM_KEYS = [...AGENT_CLAIM_KEYS, "leaseRenewalReservationId", "requestDigest"].sort(compareClaimKeys);
const CLAIM_AGENT_CLAIM_KEYS = [...AGENT_CLAIM_KEYS, "claimOperationId"].sort(compareClaimKeys);
const REGISTRY_OUTBOX_CLAIM_KEYS = [...AGENT_CLAIM_KEYS, "attemptNumber", "claimRequestId", "environment", "operationId", "outboxId", "requestDigest", "leaseMs"].sort(compareClaimKeys);
const REGISTRY_ADMISSION_RESERVATION_CLAIM_KEYS = [...AGENT_CLAIM_KEYS, "admissionId", "attemptNumber", "claimAssertionJti", "claimGeneration", "claimLeaseUntil", "claimPrincipal", "claimRequestId", "environment", "operationId", "outboxId", "registryLinkageDigest"].sort(compareClaimKeys);
const REQUEST_DIGEST = /^[a-f0-9]{64}$/;
const OUTBOX_RECEIPT_CLAIM_KEYS = [
  ...BASE_CLAIM_KEYS,
  "createdAt", "envelopeSha256", "eventId", "eventType", "idempotencyKey",
  "leaseGeneration", "projectId", "schemaVersion", "taskId", "tenantId",
].sort(compareClaimKeys);
const AGENT_OPERATIONS = Object.freeze(["transitionTask", "beginCompletionReview", "recordMessage", "claimTask", "reserveExecutionStart", "reserveLeaseRenewal", "issueMembershipAssertion", "advanceAgentRound", "renewLease", "releaseLease", "enqueueOutbox", "appendAuditEvent", "claimRegistryOperationOutbox", "reserveRegistryAdmission"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const KID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

function reject() {
  return Object.assign(new Error("Worker assertion rejected."), { code: "AUTHENTICATED_WORKER_REQUIRED" });
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !BASE64URL.test(value) || value.length % 4 === 1) throw reject();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const decoded = Uint8Array.from(binary, character => character.charCodeAt(0));
  if (encodeBase64Url(decoded) !== value) throw reject();
  return decoded;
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

function validClaims(claims, expected) {
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw reject();
  const isOutboxReceipt = claims.role === "consumer" && claims.op === "recordOutboxReceipt";
  const isStartReservation = claims.role === "agent" && claims.op === "reserveExecutionStart";
  const isLeaseRenewalReservation = claims.role === "agent" && claims.op === "reserveLeaseRenewal";
  const keys = Object.keys(claims).sort(compareClaimKeys);
  const isClaimOperation = claims.role === "agent" && claims.op === "claimTask";
  const isRegistryOutboxClaim = claims.role === "agent" && claims.op === "claimRegistryOperationOutbox";
  const isRegistryAdmissionReservation = claims.role === "agent" && claims.op === "reserveRegistryAdmission";
  const requiredKeys = claims.role === "agent"
    ? (isStartReservation ? RESERVATION_AGENT_CLAIM_KEYS
      : isLeaseRenewalReservation ? LEASE_RENEWAL_RESERVATION_AGENT_CLAIM_KEYS
        : isClaimOperation ? CLAIM_AGENT_CLAIM_KEYS
          : isRegistryOutboxClaim ? REGISTRY_OUTBOX_CLAIM_KEYS
            : isRegistryAdmissionReservation ? REGISTRY_ADMISSION_RESERVATION_CLAIM_KEYS : AGENT_CLAIM_KEYS)
    : isOutboxReceipt ? OUTBOX_RECEIPT_CLAIM_KEYS : BASE_CLAIM_KEYS;
  if (keys.length !== requiredKeys.length || keys.some((key, index) => key !== requiredKeys[index])) throw reject();
  if (claims.v !== (claims.role === "agent" || isOutboxReceipt ? 2 : 1) ||
      claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
      claims.sub !== expected.subject || claims.role !== expected.role ||
      claims.op !== expected.operation || !ID.test(claims.sub) ||
      !ID.test(claims.jti) || claims.jti.length < 22 ||
      !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)) throw reject();
  if (claims.role === "agent") {
    if (!ID.test(claims.tenantId) || !ID.test(claims.projectId) ||
        !(claims.taskId === null || (typeof claims.taskId === "string" && ID.test(claims.taskId))) ||
        claims.tenantId !== expected.tenantId || claims.projectId !== expected.projectId ||
        claims.taskId !== expected.taskId) throw reject();
    if (isClaimOperation
      ? (!ID.test(claims.claimOperationId ?? "") || claims.claimOperationId !== expected.claimOperationId)
      : expected.claimOperationId !== undefined) throw reject();
    if ((isStartReservation || isLeaseRenewalReservation) &&
        (!REQUEST_DIGEST.test(claims.requestDigest ?? "") ||
         claims.requestDigest !== expected.requestDigest)) throw reject();
    if (isLeaseRenewalReservation
      ? (!ID.test(claims.leaseRenewalReservationId ?? "") ||
         claims.leaseRenewalReservationId !== expected.leaseRenewalReservationId)
      : expected.leaseRenewalReservationId !== undefined) throw reject();
    if (isRegistryAdmissionReservation) {
      if (!ID.test(claims.admissionId ?? "") || claims.admissionId !== expected.admissionId ||
          !ID.test(claims.operationId ?? "") || claims.operationId !== expected.operationId ||
          !ID.test(claims.outboxId ?? "") || claims.outboxId !== expected.outboxId ||
          !Number.isSafeInteger(claims.attemptNumber) || claims.attemptNumber < 1 || claims.attemptNumber > 8 || claims.attemptNumber !== expected.attemptNumber ||
          !["staging", "production"].includes(claims.environment) || claims.environment !== expected.environment ||
          !ID.test(claims.claimRequestId ?? "") || claims.claimRequestId !== expected.claimRequestId ||
          claims.claimPrincipal !== "orchestrator-ledger" || claims.claimPrincipal !== expected.claimPrincipal ||
          !ID.test(claims.claimAssertionJti ?? "") || claims.claimAssertionJti !== expected.claimAssertionJti ||
          !Number.isSafeInteger(claims.claimGeneration) || claims.claimGeneration < 1 || claims.claimGeneration !== expected.claimGeneration ||
          !Number.isSafeInteger(claims.claimLeaseUntil) || claims.claimLeaseUntil < 1 || claims.claimLeaseUntil !== expected.claimLeaseUntil ||
          !REQUEST_DIGEST.test(claims.registryLinkageDigest ?? "") || claims.registryLinkageDigest !== expected.registryLinkageDigest) throw reject();
    }
    if (isRegistryOutboxClaim) {
      if (!ID.test(claims.operationId ?? "") || claims.operationId !== expected.operationId ||
          !Number.isSafeInteger(claims.attemptNumber) || claims.attemptNumber < 1 || claims.attemptNumber > 8 || claims.attemptNumber !== expected.attemptNumber ||
          !["staging", "production"].includes(claims.environment) || claims.environment !== expected.environment ||
          !ID.test(claims.outboxId ?? "") || claims.outboxId !== expected.outboxId ||
          !ID.test(claims.claimRequestId ?? "") || claims.claimRequestId !== expected.claimRequestId ||
          !REQUEST_DIGEST.test(claims.requestDigest ?? "") || claims.requestDigest !== expected.requestDigest ||
          !Number.isSafeInteger(claims.leaseMs) || claims.leaseMs < 1000 || claims.leaseMs > 300000 ||
          claims.leaseMs !== expected.leaseMs) throw reject();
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
    if (expected.role === "agent" &&
        (!ID.test(expected.tenantId) || !ID.test(expected.projectId) ||
         !(expected.taskId === null || (typeof expected.taskId === "string" && ID.test(expected.taskId))))) throw reject();
    const isStartReservation = expected.role === "agent" && expected.operation === "reserveExecutionStart";
    const isLeaseRenewalReservation = expected.role === "agent" && expected.operation === "reserveLeaseRenewal";
    const isClaimOperation = expected.role === "agent" && expected.operation === "claimTask";
    const isRegistryOutboxClaim = expected.role === "agent" && expected.operation === "claimRegistryOperationOutbox";
    const isRegistryAdmissionReservation = expected.role === "agent" && expected.operation === "reserveRegistryAdmission";
    if (isStartReservation || isLeaseRenewalReservation || isRegistryOutboxClaim
      ? !REQUEST_DIGEST.test(expected.requestDigest ?? "")
      : expected.requestDigest !== undefined) throw reject();
    if (isLeaseRenewalReservation
      ? !ID.test(expected.leaseRenewalReservationId ?? "")
      : expected.leaseRenewalReservationId !== undefined) throw reject();
    if (isClaimOperation
      ? !ID.test(expected.claimOperationId ?? "")
      : expected.claimOperationId !== undefined) throw reject();
    if (isRegistryAdmissionReservation
      ? (!ID.test(expected.operationId ?? "") || !ID.test(expected.outboxId ?? "") ||
         !Number.isSafeInteger(expected.attemptNumber) || expected.attemptNumber < 1 || expected.attemptNumber > 8 ||
         !["staging", "production"].includes(expected.environment) ||
         !ID.test(expected.admissionId ?? "") || !ID.test(expected.claimRequestId ?? "") ||
         expected.claimPrincipal !== "orchestrator-ledger" ||
         !ID.test(expected.claimAssertionJti ?? "") ||
         !Number.isSafeInteger(expected.claimGeneration) || expected.claimGeneration < 1 ||
         !Number.isSafeInteger(expected.claimLeaseUntil) || expected.claimLeaseUntil < 1 ||
         !REQUEST_DIGEST.test(expected.registryLinkageDigest ?? ""))
      : (!isRegistryOutboxClaim &&
         (expected.admissionId !== undefined || expected.claimRequestId !== undefined ||
          expected.claimPrincipal !== undefined || expected.claimAssertionJti !== undefined ||
          expected.claimGeneration !== undefined || expected.claimLeaseUntil !== undefined ||
          expected.registryLinkageDigest !== undefined))) throw reject();
    if (isRegistryOutboxClaim
      ? (!ID.test(expected.operationId ?? "") || !Number.isSafeInteger(expected.attemptNumber) || expected.attemptNumber < 1 || expected.attemptNumber > 8 || !["staging", "production"].includes(expected.environment) || !ID.test(expected.outboxId ?? "") ||
         !ID.test(expected.claimRequestId ?? "") || !REQUEST_DIGEST.test(expected.requestDigest ?? "") ||
         !Number.isSafeInteger(expected.leaseMs) || expected.leaseMs < 1000 || expected.leaseMs > 300000)
      : (!isRegistryAdmissionReservation &&
         (expected.operationId !== undefined || expected.outboxId !== undefined || expected.attemptNumber !== undefined || expected.environment !== undefined ||
          expected.claimRequestId !== undefined || expected.leaseMs !== undefined ||
          (expected.role === "agent" && expected.operation !== "reserveExecutionStart" &&
           expected.operation !== "reserveLeaseRenewal" && expected.requestDigest !== undefined)))) throw reject();
    const isOutboxReceipt = expected.role === "consumer" && expected.operation === "recordOutboxReceipt";
    if (isOutboxReceipt) outboxReceiptScope(expected);
    const expectedVersion = expected.role === "agent" || isOutboxReceipt ? "v2" : "v1";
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
      ...(claims.role === "agent" ? { tenantId: claims.tenantId, projectId: claims.projectId, taskId: claims.taskId } : {}),
      ...(claims.role === "agent" && claims.op === "reserveExecutionStart" ? { requestDigest: claims.requestDigest } : {}),
      ...(claims.role === "agent" && claims.op === "claimTask" ? { claimOperationId: claims.claimOperationId } : {}),
      ...(isRegistryOutboxClaim ? { operationId: claims.operationId, outboxId: claims.outboxId,
        attemptNumber: claims.attemptNumber, environment: claims.environment,
        claimRequestId: claims.claimRequestId, requestDigest: claims.requestDigest, leaseMs: claims.leaseMs } : {}),
      ...(isOutboxReceipt ? outboxReceiptScope(claims) : {}),
    });
  } catch {
    throw reject();
  }
}

/**
 * Mint a short-lived agent capability bound to a tenant/project and, except
 * for candidate discovery, one task. Invoke only after server-side policy checks.
 */
export async function createAgentWorkerAssertion(keySet, activeKid, expected) {
  try {
    if (!expected || !Number.isSafeInteger(expected.nowMs) || expected.nowMs < 1 ||
        !ID.test(expected.subject) || !AGENT_OPERATIONS.includes(expected.operation) ||
        !ID.test(expected.tenantId) || !ID.test(expected.projectId) || !KID.test(activeKid)) throw reject();
    const taskId = expected.taskId ?? null;
    if (!(taskId === null || (typeof taskId === "string" && ID.test(taskId))) ||
        (taskId === null && !["claimTask", "issueMembershipAssertion"].includes(expected.operation))) throw reject();
    const isStartReservation = expected.operation === "reserveExecutionStart";
    const isLeaseRenewalReservation = expected.operation === "reserveLeaseRenewal";
    const isClaimOperation = expected.operation === "claimTask";
    const isRegistryOutboxClaim = expected.operation === "claimRegistryOperationOutbox";
    const isRegistryAdmissionReservation = expected.operation === "reserveRegistryAdmission";
    if (isStartReservation || isLeaseRenewalReservation || isRegistryOutboxClaim
      ? !REQUEST_DIGEST.test(expected.requestDigest ?? "")
      : expected.requestDigest !== undefined) throw reject();
    if (isLeaseRenewalReservation
      ? !ID.test(expected.leaseRenewalReservationId ?? "")
      : expected.leaseRenewalReservationId !== undefined) throw reject();
    if (isClaimOperation
      ? !ID.test(expected.claimOperationId ?? "")
      : expected.claimOperationId !== undefined) throw reject();
    if (isRegistryAdmissionReservation
      ? (!ID.test(expected.operationId ?? "") || !ID.test(expected.outboxId ?? "") ||
         !Number.isSafeInteger(expected.attemptNumber) || expected.attemptNumber < 1 || expected.attemptNumber > 8 ||
         !["staging", "production"].includes(expected.environment) ||
         !ID.test(expected.admissionId ?? "") || !ID.test(expected.claimRequestId ?? "") ||
         expected.claimPrincipal !== "orchestrator-ledger" ||
         !ID.test(expected.claimAssertionJti ?? "") ||
         !Number.isSafeInteger(expected.claimGeneration) || expected.claimGeneration < 1 ||
         !Number.isSafeInteger(expected.claimLeaseUntil) || expected.claimLeaseUntil < 1 ||
         !REQUEST_DIGEST.test(expected.registryLinkageDigest ?? ""))
      : (!isRegistryOutboxClaim &&
         (expected.admissionId !== undefined || expected.claimRequestId !== undefined ||
          expected.claimPrincipal !== undefined || expected.claimAssertionJti !== undefined ||
          expected.claimGeneration !== undefined || expected.claimLeaseUntil !== undefined ||
          expected.registryLinkageDigest !== undefined))) throw reject();
    if (isRegistryOutboxClaim
      ? (typeof expected.operationId !== "string" || !ID.test(expected.operationId) ||
         !Number.isSafeInteger(expected.attemptNumber) || expected.attemptNumber < 1 || expected.attemptNumber > 8 ||
         !["staging", "production"].includes(expected.environment) ||
         typeof expected.outboxId !== "string" || !ID.test(expected.outboxId) ||
         typeof expected.claimRequestId !== "string" || !ID.test(expected.claimRequestId) ||
         !Number.isSafeInteger(expected.leaseMs) || expected.leaseMs < 1000 || expected.leaseMs > 300000)
      : (!isRegistryAdmissionReservation &&
         (expected.operationId !== undefined || expected.attemptNumber !== undefined || expected.environment !== undefined || expected.outboxId !== undefined ||
          expected.claimRequestId !== undefined || expected.leaseMs !== undefined))) throw reject();
    const keyBytes = loadKey(keySet, activeKid);
    const issuedAt = Math.floor(expected.nowMs / 1000);
    const claims = {
      v: 2, iss: ISSUER, aud: AUDIENCE, sub: expected.subject, role: "agent",
      op: expected.operation, iat: issuedAt, exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "jti-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
      tenantId: expected.tenantId, projectId: expected.projectId, taskId,
      ...(isStartReservation || isLeaseRenewalReservation ? { requestDigest: expected.requestDigest } : {}),
      ...(isLeaseRenewalReservation ? { leaseRenewalReservationId: expected.leaseRenewalReservationId } : {}),
      ...(isClaimOperation ? { claimOperationId: expected.claimOperationId } : {}),
      ...(isRegistryOutboxClaim ? { operationId: expected.operationId, outboxId: expected.outboxId,
        attemptNumber: expected.attemptNumber, environment: expected.environment,
        claimRequestId: expected.claimRequestId, requestDigest: expected.requestDigest, leaseMs: expected.leaseMs } : {}),
      ...(isRegistryAdmissionReservation ? {
        admissionId: expected.admissionId, operationId: expected.operationId, outboxId: expected.outboxId,
        attemptNumber: expected.attemptNumber, environment: expected.environment,
        claimRequestId: expected.claimRequestId, claimPrincipal: expected.claimPrincipal,
        claimAssertionJti: expected.claimAssertionJti, claimGeneration: expected.claimGeneration,
        claimLeaseUntil: expected.claimLeaseUntil, registryLinkageDigest: expected.registryLinkageDigest,
      } : {}),
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "v2." + activeKid + "." + payload;
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
    return signingInput + "." + encodeBase64Url(signature);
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
    const issuedAt = Math.floor(expected.nowMs / 1000);
    const isOutboxReceipt = expected.role === "consumer" && expected.operation === "recordOutboxReceipt";
    const receiptScope = isOutboxReceipt ? outboxReceiptScope(expected) : {};
    const claims = {
      v: isOutboxReceipt ? 2 : 1,
      iss: ISSUER,
      aud: AUDIENCE,
      sub: expected.subject,
      role: expected.role,
      op: expected.operation,
      iat: issuedAt,
      exp: issuedAt + MAX_LIFETIME_SECONDS,
      jti: "jti-" + encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
      ...receiptScope,
    };
    const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
    const signingInput = "v" + claims.v + "." + activeKid + "." + payload;
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
    return signingInput + "." + encodeBase64Url(signature);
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
