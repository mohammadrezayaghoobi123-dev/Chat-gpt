import { validateLedgerTerminalReceiptForPermitAdmission } from "../tenant-registry.js";
import { verifyHistoricalRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import {
  createRegistryTerminalAttestation,
  registryTerminalDirectoryAcceptanceDigest,
  verifyRegistryTerminalAttestation,
} from "../identity/registry-terminal-attestation.js";
import { compareCanonicalStrings, sha256Canonical } from "../orchestrator-protocol.js";
import { verifyCloudflareAccessServiceToken } from "../identity/cloudflare-access-jwt.js";

export { RegistryTerminalAttestationRegistry } from "./attestation-registry.js";

const MAX_BODY_BYTES = 4096;
const ASSERTION_TTL_SECONDS = 900;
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

async function readRequestTextLimited(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) throw Object.assign(new Error("Request body is absent."), { code: "REQUEST_INVALID" });
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw Object.assign(new Error("Request body is too large."), { code: "REQUEST_TOO_LARGE" });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw Object.assign(new Error("Request body is not valid UTF-8."), { code: "REQUEST_INVALID" });
  }
}

async function readGatewayEvidenceResponse(response) {
  if (!response || response.status !== 200 || response.redirected === true ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers?.get("content-type") ?? "")) {
    throw Object.assign(new Error("Evidence Gateway response is unavailable."), { code: "EVIDENCE_UNAVAILABLE" });
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw Object.assign(new Error("Evidence Gateway response body is absent."), { code: "EVIDENCE_INVALID" });
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 1_000_000) {
        try { await reader.cancel(); } catch {}
        throw Object.assign(new Error("Evidence Gateway response is too large."), { code: "EVIDENCE_INVALID" });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let bundle;
  try {
    bundle = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw Object.assign(new Error("Evidence Gateway response is malformed."), { code: "EVIDENCE_INVALID" });
  }
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle) ||
      Object.getPrototypeOf(bundle) !== Object.prototype ||
      Object.keys(bundle).sort(compareCanonicalStrings).join(",") !== "directoryReceipt,historicalReservation,ledgerReceipt") {
    throw Object.assign(new Error("Evidence Gateway response shape is invalid."), { code: "EVIDENCE_INVALID" });
  }
  return bundle;
}

async function readRegistryEvidence(env, scope) {
  const gatewayUrlValue = env.REGISTRY_EVIDENCE_GATEWAY_URL;
  const clientId = env.CLOUDFLARE_ACCESS_CLIENT_ID;
  const clientSecret = env.CLOUDFLARE_ACCESS_CLIENT_SECRET;
  if (typeof gatewayUrlValue !== "string" ||
      typeof clientId !== "string" || clientId.length < 8 ||
      typeof clientSecret !== "string" || clientSecret.length < 32) {
    throw Object.assign(new Error("Evidence Gateway is not configured."), { code: "EVIDENCE_UNAVAILABLE" });
  }
  let gatewayUrl;
  try {
    gatewayUrl = new URL(gatewayUrlValue);
  } catch {
    throw Object.assign(new Error("Evidence Gateway URL is invalid."), { code: "EVIDENCE_INVALID" });
  }
  if (gatewayUrl.protocol !== "https:" || gatewayUrl.username || gatewayUrl.password ||
      gatewayUrl.pathname !== "/internal/registry-terminal-evidence" ||
      gatewayUrl.search || gatewayUrl.hash || gatewayUrl.port) {
    throw Object.assign(new Error("Evidence Gateway URL is invalid."), { code: "EVIDENCE_INVALID" });
  }

  let response;
  try {
    response = await globalThis.fetch(gatewayUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-access-client-id": clientId,
        "cf-access-client-secret": clientSecret,
      },
      body: JSON.stringify({
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        taskId: scope.taskId,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw Object.assign(new Error("Evidence Gateway is unavailable."), { code: "EVIDENCE_UNAVAILABLE" });
  }

  const bundle = await readGatewayEvidenceResponse(response);
  const { ledgerReceipt, directoryReceipt, historicalReservation } = bundle;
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

  if (!validDirectoryAcceptance(directoryReceipt, proof, scope) ||
      !validHistoricalReservation(historicalReservation, proof)) {
    throw Object.assign(new Error("Directory evidence invalid."), { code: "EVIDENCE_INVALID" });
  }

  let verifiedReservation;
  try {
    verifiedReservation = await verifyHistoricalRegistryAdmissionReservationAssertion(
      historicalReservation.reservationAssertion,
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
      historicalReservation.reservedAt,
    );
  } catch {
    throw Object.assign(new Error("Historical Reservation signature invalid."), { code: "EVIDENCE_INVALID" });
  }
  if (verifiedReservation.jti !== historicalReservation.reservationAssertionJti ||
      verifiedReservation.keyId !== historicalReservation.reservationKeyId ||
      await rawSha256Hex(historicalReservation.reservationAssertion) !== historicalReservation.reservationDigest) {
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

async function verifyPersistedAttestation({
  assertion, assertionDigest, publicKeys, keyStatus, expectedClaims,
} = {}) {
  if (typeof assertion !== "string" || assertion.length < 1 ||
      !SHA256.test(assertionDigest ?? "") ||
      await sha256Canonical({ assertion }) !== assertionDigest) {
    throw Object.assign(new Error("Persisted attestation digest is invalid."), { code: "ATTESTATION_INVALID" });
  }
  return verifyRegistryTerminalAttestation(
    assertion,
    publicKeys,
    keyStatus,
    expectedClaims,
    Date.now(),
  );
}

async function attest(request, env) {
  const requestUrl = new URL(request.url);
  const allowedHost = env.REGISTRY_TERMINAL_ATTESTOR_HOST;
  if (requestUrl.protocol !== "https:" || typeof allowedHost !== "string" ||
      !/^[a-z0-9.-]+$/i.test(allowedHost) || requestUrl.host !== allowedHost ||
      requestUrl.search || requestUrl.hash) {
    return response(403, { error: "forbidden" });
  }
  // Cloudflare Access enforces the service-token policy at the custom hostname;
  // workers.dev is disabled for this Worker and the exact host is checked here.
  const accessAssertion = request.headers.get("cf-access-jwt-assertion") ?? "";
  if (!accessAssertion || accessAssertion.length > 16_384) {
    return response(401, { error: "unauthorized" });
  }
  const accessVerification = await verifyCloudflareAccessServiceToken(accessAssertion, {
    issuer: env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_ISSUER,
    audience: env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_AUDIENCE,
    serviceTokenClientId: env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_SERVICE_TOKEN_CLIENT_ID,
  });
  if (accessVerification === "unavailable") {
    return response(503, { error: "access_authentication_unavailable" });
  }
  if (accessVerification !== "valid") {
    return response(401, { error: "unauthorized" });
  }

  if ((request.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return response(415, { error: "unsupported_media_type" });
  }
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader)) return response(400, { error: "invalid_request" });
    if (Number(contentLengthHeader) > MAX_BODY_BYTES) {
      return response(413, { error: "request_too_large" });
    }
  }
  let rawBody;
  try {
    rawBody = await readRequestTextLimited(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error?.code === "REQUEST_TOO_LARGE") return response(413, { error: "request_too_large" });
    return response(400, { error: "invalid_request" });
  }
  let body;
  try { body = JSON.parse(rawBody); } catch { return response(400, { error: "invalid_request" }); }
  const expectedKeys = ["projectId", "taskId", "tenantId"];
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.getPrototypeOf(body) !== Object.prototype ||
      Object.keys(body).sort(compareCanonicalStrings).join(",") !== expectedKeys.join(",") ||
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
  const publicKeys = parseRecord(env.REGISTRY_TERMINAL_ATTESTOR_PUBLIC_KEYS);
  const keyStatus = parseRecord(env.REGISTRY_TERMINAL_ATTESTOR_KEY_STATUS);
  const keyId = env.REGISTRY_TERMINAL_ATTESTOR_KEY_ID;
  const activePublicKey = publicKeys?.[keyId];
  const activeKeyStatus = keyStatus?.[keyId];
  if (!privateJwk || typeof keyId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(keyId) ||
      !publicKeys || !keyStatus ||
      !activePublicKey || activeKeyStatus?.status !== "active" ||
      activePublicKey.kty !== privateJwk.kty ||
      activePublicKey.crv !== privateJwk.crv ||
      activePublicKey.x !== privateJwk.x) {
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

  const expectedAttestationClaims = {
    environment,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    taskId: scope.taskId,
    operationId: proof.operationId,
    outboxId: proof.outboxId,
    admissionId: proof.admissionId,
    attemptNumber: proof.attemptNumber,
    terminalState: "COMPLETED",
    ledgerReceiptDigest: ledgerReceipt.receiptDigest,
    directoryAcceptanceDigest,
    directoryAcceptanceEventId,
    registryLinkageDigest: proof.registryLinkageDigest,
  };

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
    try {
      await verifyPersistedAttestation({
        assertion: reservation.assertion,
        assertionDigest: reservation.assertionDigest,
        publicKeys,
        keyStatus,
        expectedClaims: expectedAttestationClaims,
      });
    } catch {
      return response(503, { error: "attestor_registry_unavailable" });
    }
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
  try {
    await verifyPersistedAttestation({
      assertion: committed.assertion,
      assertionDigest: committed.assertionDigest,
      publicKeys,
      keyStatus,
      expectedClaims: expectedAttestationClaims,
    });
  } catch {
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