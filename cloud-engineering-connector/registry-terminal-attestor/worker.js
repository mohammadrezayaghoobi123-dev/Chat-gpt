import { validateLedgerTerminalReceiptForPermitAdmission } from "../tenant-registry.js";
import { verifyHistoricalRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import {
  createRegistryTerminalAttestation,
  registryTerminalDirectoryAcceptanceDigest,
} from "../identity/registry-terminal-attestation.js";
import { sha256Canonical } from "../orchestrator-protocol.js";

export { RegistryTerminalAttestationRegistry } from "./attestation-registry.js";

const MAX_BODY_BYTES = 4096;
const ASSERTION_TTL_SECONDS = 900;
const LEDGER_OBJECT_NAME = "platform-task-admission-global-v1";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

function parseRecord(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) return null;
  return value;
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function validNamespace(namespace) {
  return Boolean(namespace && typeof namespace.get === "function" &&
    typeof namespace.idFromName === "function");
}

function sameFields(left, right, fields) {
  return fields.every(field => left?.[field] === right?.[field]);
}

function rawSha256Hex(value) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)).then(bytes =>
    Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join(""));
}

function validDirectoryAcceptance(receipt, proof, scope) {
  return Boolean(
    receipt?.found === true && receipt.valid === true && receipt.terminal === false &&
    receipt.environment === scope.environment &&
    receipt.tenantId === scope.tenantId &&
    receipt.projectId === scope.projectId &&
    receipt.taskId === scope.taskId &&
    receipt.operationId === proof.operationId &&
    receipt.requestDigest === proof.registryOperationDigest &&
    receipt.operationState === "ACCEPTED" &&
    receipt.outboxState === "LEASED" &&
    receipt.outboxId === proof.outboxId &&
    Number(receipt.attemptNumber) === proof.attemptNumber &&
    Number(receipt.eventRevision) === 1 &&
    typeof receipt.eventId === "string" && IDENTIFIER.test(receipt.eventId) &&
    receipt.acceptanceId === receipt.eventId &&
    receipt.sourceLedgerReceiptDigest === null
  );
}

function validHistoricalReservation(historical, proof) {
  return Boolean(
    historical?.found === true && historical.valid === true &&
    historical.linkageVersion === 1 &&
    sameFields(historical, proof, [
      "admissionId", "tenantId", "projectId", "taskId", "environment",
      "operationId", "outboxId", "attemptNumber", "claimRequestId",
      "claimPrincipal", "claimGeneration", "claimAssertionJti", "claimLeaseUntil",
      "registryOperationDigest", "registryAcceptanceReceiptDigest", "registryLinkageDigest",
      "reservationAssertionJti", "reservationKeyId", "reservationAssertion", "reservedAt",
    ]) &&
    historical.reservationDigest === proof.reservationAssertionDigest &&
    SHA256.test(historical.reservationDigest ?? "")
  );
}

async function readRegistryEvidence(env, scope) {
  if (!validNamespace(env.ORCHESTRATOR_LEDGER) || !validNamespace(env.TENANT_DIRECTORY)) {
    throw Object.assign(new Error("Evidence bindings unavailable."), { code: "BINDING_UNAVAILABLE" });
  }
  const ledger = env.ORCHESTRATOR_LEDGER.get(
    env.ORCHESTRATOR_LEDGER.idFromName(LEDGER_OBJECT_NAME),
  );
  let ledgerReceipt;
  try {
    ledgerReceipt = await ledger.getHistoricalRegistryAdmissionProof({
      taskId: scope.taskId,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
    });
  } catch {
    throw Object.assign(new Error("Ledger evidence unavailable."), { code: "EVIDENCE_UNAVAILABLE" });
  }
  const proof = ledgerReceipt?.registryAdmissionProof;
  if (ledgerReceipt?.found !== true || ledgerReceipt.valid !== true ||
      ledgerReceipt.receiptVersion !== 3 || ledgerReceipt.terminal !== true ||
      ledgerReceipt.state !== "COMPLETED" || !proof) {
    throw Object.assign(new Error("Ledger terminal evidence invalid."), { code: "EVIDENCE_INVALID" });
  }

  const root = {
    task_id: proof.taskId,
    project_id: proof.projectId,
    environment: proof.environment,
    operation_id: proof.operationId,
    attempt_number: proof.attemptNumber,
    request_digest: proof.registryOperationDigest,
  };
  const reservationPublicKeys = parseRecord(env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS);
  const reservationKeyStatus = parseRecord(env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS);
  const validLedgerProof = await validateLedgerTerminalReceiptForPermitAdmission(
    ledgerReceipt,
    root,
    scope.tenantId,
    { reservationPublicKeys, reservationKeyStatus },
  );
  if (!validLedgerProof ||
      proof.tenantId !== scope.tenantId ||
      proof.projectId !== scope.projectId ||
      proof.taskId !== scope.taskId ||
      proof.environment !== scope.environment) {
    throw Object.assign(new Error("Ledger Registry proof invalid."), { code: "EVIDENCE_INVALID" });
  }

  const directory = env.TENANT_DIRECTORY.get(
    env.TENANT_DIRECTORY.idFromName(scope.tenantId),
  );
  let directoryReceipt;
  let historical;
  try {
    directoryReceipt = await directory.getRegistryOperationReceipt({
      operationId: proof.operationId,
      tenantId: scope.tenantId,
      environment: scope.environment,
      requestDigest: proof.registryOperationDigest,
    });
    historical = await directory.getHistoricalRegistryAdmissionReservation({
      admissionId: proof.admissionId,
      tenantId: scope.tenantId,
    });
  } catch {
    throw Object.assign(new Error("Directory evidence unavailable."), { code: "EVIDENCE_UNAVAILABLE" });
  }
  if (!validDirectoryAcceptance(directoryReceipt, proof, scope) ||
      !validHistoricalReservation(historical, proof)) {
    throw Object.assign(new Error("Directory evidence invalid."), { code: "EVIDENCE_INVALID" });
  }

  let verifiedReservation;
  try {
    verifiedReservation = await verifyHistoricalRegistryAdmissionReservationAssertion(
      historical.reservationAssertion,
      reservationPublicKeys,
      reservationKeyStatus,
      {
        admissionId: proof.admissionId,
        tenantId: proof.tenantId,
        projectId: proof.projectId,
        taskId: proof.taskId,
        environment: proof.environment,
        operationId: proof.operationId,
        outboxId: proof.outboxId,
        attemptNumber: proof.attemptNumber,
        registryOperationDigest: proof.registryOperationDigest,
        registryAcceptanceReceiptDigest: proof.registryAcceptanceReceiptDigest,
        registryLinkageDigest: proof.registryLinkageDigest,
        claimRequestId: proof.claimRequestId,
        claimPrincipal: proof.claimPrincipal,
        claimGeneration: proof.claimGeneration,
        claimAssertionJti: proof.claimAssertionJti,
        claimLeaseUntil: proof.claimLeaseUntil,
      },
      historical.reservedAt,
    );
  } catch {
    throw Object.assign(new Error("Historical Reservation signature invalid."), { code: "EVIDENCE_INVALID" });
  }
  if (verifiedReservation.jti !== historical.reservationAssertionJti ||
      verifiedReservation.keyId !== historical.reservationKeyId ||
      await rawSha256Hex(historical.reservationAssertion) !== historical.reservationDigest) {
    throw Object.assign(new Error("Historical Reservation signature invalid."), { code: "EVIDENCE_INVALID" });
  }

  const directoryAcceptanceDigest = await registryTerminalDirectoryAcceptanceDigest(directoryReceipt);
  return {
    ledgerReceipt,
    proof,
    directoryReceipt,
    directoryAcceptanceDigest,
    directoryAcceptanceEventId: directoryReceipt.eventId,
  };
}

async function attest(request, env) {
  const configuredClientId = env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_ID;
  const configuredClientSecret = env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_SECRET;
  if (typeof configuredClientId !== "string" || configuredClientId.length < 8 ||
      typeof configuredClientSecret !== "string" || configuredClientSecret.length < 32) {
    return response(503, { error: "attestor_not_configured" });
  }
  if (!constantTimeEqual(request.headers.get("cf-access-client-id") ?? "", configuredClientId) ||
      !constantTimeEqual(request.headers.get("cf-access-client-secret") ?? "", configuredClientSecret)) {
    return response(401, { error: "unauthorized" });
  }

  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return response(413, { error: "request_too_large" });
  }
  let rawBody;
  try { rawBody = await request.text(); } catch { return response(400, { error: "invalid_request" }); }
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return response(413, { error: "request_too_large" });
  }
  let body;
  try { body = JSON.parse(rawBody); } catch { return response(400, { error: "invalid_request" }); }
  const expectedKeys = ["projectId", "taskId", "tenantId"];
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.getPrototypeOf(body) !== Object.prototype ||
      Object.keys(body).sort().join(",") !== expectedKeys.join(",") ||
      !IDENTIFIER.test(body.tenantId ?? "") ||
      !IDENTIFIER.test(body.projectId ?? "") ||
      !IDENTIFIER.test(body.taskId ?? "")) {
    return response(400, { error: "invalid_request" });
  }

  const environment = env.TENANT_REGISTRY_ENVIRONMENT;
  if (!(environment === "staging" || environment === "production")) {
    return response(503, { error: "attestor_not_configured" });
  }
  if (!validNamespace(env.REGISTRY_TERMINAL_ATTESTATIONS)) {
    return response(503, { error: "attestor_registry_unavailable" });
  }
  const privateJwk = parseRecord(env.REGISTRY_TERMINAL_ATTESTOR_PRIVATE_JWK);
  const keyId = env.REGISTRY_TERMINAL_ATTESTOR_KEY_ID;
  if (!privateJwk || typeof keyId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyId)) {
    return response(503, { error: "attestor_key_unavailable" });
  }

  const scope = {
    tenantId: body.tenantId,
    projectId: body.projectId,
    taskId: body.taskId,
    environment,
  };
  let evidence;
  try {
    evidence = await readRegistryEvidence(env, scope);
  } catch (error) {
    if (error?.code === "BINDING_UNAVAILABLE" || error?.code === "EVIDENCE_UNAVAILABLE") {
      return response(503, { error: "evidence_unavailable" });
    }
    return response(409, { error: "registry_terminal_evidence_invalid" });
  }

  const { ledgerReceipt, proof, directoryReceipt, directoryAcceptanceDigest, directoryAcceptanceEventId } = evidence;
  const evidenceDigest = await sha256Canonical({
    v: 1,
    environment,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    taskId: scope.taskId,
    operationId: proof.operationId,
    outboxId: proof.outboxId,
    admissionId: proof.admissionId,
    attemptNumber: proof.attemptNumber,
    ledgerReceiptDigest: ledgerReceipt.receiptDigest,
    registryLinkageDigest: proof.registryLinkageDigest,
    directoryAcceptanceDigest,
    directoryAcceptanceEventId,
  });

  let registry;
  try {
    registry = env.REGISTRY_TERMINAL_ATTESTATIONS.get(
      env.REGISTRY_TERMINAL_ATTESTATIONS.idFromName(proof.operationId),
    );
  } catch {
    return response(503, { error: "attestor_registry_unavailable" });
  }

  const nowMs = Date.now();
  let reservation;
  try {
    reservation = await registry.reserveIssuance({
      operationId: proof.operationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: ASSERTION_TTL_SECONDS,
    });
  } catch {
    return response(409, { error: "attestor_issuance_conflict" });
  }
  if (reservation?.existing === true && typeof reservation.assertion === "string" &&
      SHA256.test(reservation.assertionDigest ?? "")) {
    return response(200, {
      found: true,
      valid: true,
      assertion: reservation.assertion,
      assertionDigest: reservation.assertionDigest,
    });
  }
  if (!reservation || reservation.found !== true ||
      !Number.isSafeInteger(reservation.generation) ||
      !IDENTIFIER.test(reservation.jti ?? "") ||
      !Number.isSafeInteger(reservation.issuedAt) ||
      !Number.isSafeInteger(reservation.expiresAt)) {
    return response(503, { error: "attestor_registry_unavailable" });
  }

  const claims = {
    admissionId: proof.admissionId,
    attemptNumber: proof.attemptNumber,
    aud: "tenant-directory-and-registry",
    directoryAcceptanceDigest,
    directoryAcceptanceEventId,
    environment,
    exp: Math.floor(reservation.expiresAt / 1000),
    iat: Math.floor(reservation.issuedAt / 1000),
    iss: "master-brain-registry-terminal-attestor",
    jti: reservation.jti,
    ledgerReceiptDigest: ledgerReceipt.receiptDigest,
    operation: "attestRegistryTerminalization",
    operationId: proof.operationId,
    outboxId: proof.outboxId,
    projectId: proof.projectId,
    registryLinkageDigest: proof.registryLinkageDigest,
    terminalState: "COMPLETED",
    sub: "service:registry-terminal-attestor",
    taskId: proof.taskId,
    tenantId: proof.tenantId,
    v: 1,
  };

  let assertion;
  try {
    assertion = await createRegistryTerminalAttestation(privateJwk, keyId, claims);
  } catch {
    return response(503, { error: "attestor_key_unavailable" });
  }
  const assertionDigest = await sha256Canonical({ assertion });
  let committed;
  try {
    committed = await registry.commitIssuance({
      operationId: proof.operationId,
      evidenceDigest,
      generation: reservation.generation,
      jti: reservation.jti,
      issuedAt: reservation.issuedAt,
      expiresAt: reservation.expiresAt,
      assertion,
      assertionDigest,
      nowMs: Date.now(),
    });
  } catch {
    return response(409, { error: "attestor_issuance_conflict" });
  }
  if (committed?.found !== true || typeof committed.assertion !== "string" ||
      !SHA256.test(committed.assertionDigest ?? "")) {
    return response(503, { error: "attestor_registry_unavailable" });
  }
  return response(200, {
    found: true,
    valid: true,
    assertion: committed.assertion,
    assertionDigest: committed.assertionDigest,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/attest") return response(404, { error: "not_found" });
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method_not_allowed" }), {
        status: 405,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          allow: "POST",
          "x-content-type-options": "nosniff",
        },
      });
    }
    return attest(request, env);
  },
};
