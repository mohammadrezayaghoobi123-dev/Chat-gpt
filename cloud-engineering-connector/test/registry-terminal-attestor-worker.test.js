import test from "node:test";
import assert from "node:assert/strict";
import worker from "../registry-terminal-attestor/worker.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import {
  registryTerminalDirectoryAcceptanceDigest,
  verifyRegistryTerminalAttestation,
} from "../identity/registry-terminal-attestation.js";
import { registryTerminalReceiptPayload } from "../cloudflare-test/registry-terminal-receipt-test-helpers.js";
import { sha256Canonical } from "../orchestrator-protocol.js";

const accessClientId = "test-attestor-client-id-0123456789";
const accessClientSecret = "test-attestor-client-secret-0123456789";

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function makeReservationSigner() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateJwk: {
      crv: privateJwk.crv, d: privateJwk.d, ext: true, key_ops: ["sign"],
      kty: privateJwk.kty, x: privateJwk.x,
    },
    publicJwk: {
      crv: publicJwk.crv, ext: true, key_ops: ["verify"],
      kty: publicJwk.kty, x: publicJwk.x,
    },
  };
}

async function makeEvidence() {
  const tenantId = "tenant-attestor-worker";
  const projectId = "project-001";
  const taskId = "task-attestor-worker";
  const operationId = "op-" + "a".repeat(64);
  const requestDigest = "d".repeat(64);
  const admissionId = "admission-attestor-worker";
  const outboxId = "outbox-attestor-worker";
  const attemptNumber = 1;
  const environment = "staging";
  const reservedAt = Date.now();
  const claimLeaseUntil = reservedAt + 120_000;
  const linkage = {
    admissionId,
    attemptNumber,
    claimAssertionJti: "claim-jti-attestor-worker",
    claimGeneration: 1,
    claimLeaseUntil,
    claimPrincipal: "orchestrator-ledger",
    claimRequestId: "claim-request-attestor-worker",
    environment,
    linkageVersion: 1,
    operationId,
    outboxId,
    projectId,
    registryAcceptanceReceiptDigest: "c".repeat(64),
    registryOperationDigest: requestDigest,
    taskId,
    tenantId,
  };
  const registryLinkageDigest = await sha256Canonical(linkage);
  const reservationSigner = await makeReservationSigner();
  const nowSeconds = Math.floor(reservedAt / 1000);
  const reservationAssertion = await createRegistryAdmissionReservationAssertion(
    reservationSigner.privateJwk,
    "reservationA",
    {
      admissionId,
      aud: "tenant-directory",
      claimAssertionJti: linkage.claimAssertionJti,
      claimGeneration: linkage.claimGeneration,
      claimLeaseUntil,
      claimPrincipal: linkage.claimPrincipal,
      claimRequestId: linkage.claimRequestId,
      exp: nowSeconds + 30,
      iat: nowSeconds,
      iss: "platform-admission-directory-signer",
      jti: "reservation-jti-attestor-worker",
      operation: "reserveRegistryAdmission",
      operationId,
      outboxId,
      projectId,
      registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
      registryLinkageDigest,
      registryOperationDigest: requestDigest,
      sub: "service:platform-admission-directory-signer",
      taskId,
      tenantId,
      attemptNumber,
      environment,
      v: 1,
    },
  );
  const reservationAssertionDigestBytes = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(reservationAssertion),
  );
  const reservationAssertionDigest = Array.from(
    new Uint8Array(reservationAssertionDigestBytes),
    byte => byte.toString(16).padStart(2, "0"),
  ).join("");
  const registryAdmissionProof = {
    ...linkage,
    registryLinkageDigest,
    reservationAssertion,
    reservationAssertionDigest,
    reservationAssertionJti: "reservation-jti-attestor-worker",
    reservationKeyId: "reservationA",
    reservedAt,
  };
  const completionReview = {
    reviewRequestId: "review-request-001",
    completionReviewReceiptId: "review-receipt-001",
    reviewOutcome: "SUPPORTED",
    reviewReportDigest: "c".repeat(64),
    reviewerId: "reviewer-001",
    reviewerJti: "review-jti-001",
    reviewerKeyId: "reviewer-key-001",
    reviewerRole: "reviewer",
    reviewerOperation: "submitCompletionReview",
    reviewerIssuedAt: 100,
    reviewerExpiresAt: 145,
    reviewerConsumedAt: 110,
    reviewerAssertionDigest: "d".repeat(64),
    reviewerLeaseGeneration: 1,
    commitSha: "f".repeat(40),
    evidenceDigest: "e".repeat(64),
    policyVersion: "completion-policy-v1",
    provisionalCompletionAuthorized: false,
    provisionalCompletionPolicyVersion: "",
    taskVersionBefore: 2,
    taskVersionAfter: 3,
    reviewReceiptCreatedAt: 123456,
  };
  const baseReceipt = {
    found: true,
    valid: true,
    terminal: true,
    receiptVersion: 2,
    taskId,
    tenantId,
    projectId,
    state: "COMPLETED",
    version: 3,
    updatedAt: reservedAt,
    admissionId,
    admissionJti: "admission-jti-attestor-worker",
    taskDigest: "a".repeat(64),
    grantDigest: "b".repeat(64),
    completionReview,
  };
  const payload = registryTerminalReceiptPayload(baseReceipt, {
    receiptVersion: 3,
    registryAdmissionProof,
  });
  const ledgerReceipt = {
    ...baseReceipt,
    ...payload,
    registryAdmissionProof,
    receiptDigest: await sha256Canonical(payload),
  };
  const acceptanceEventId = "directory-acceptance-attestor-worker";
  const directoryReceipt = {
    found: true,
    valid: true,
    terminal: false,
    environment,
    tenantId,
    projectId,
    taskId,
    operationId,
    requestDigest,
    operationState: "ACCEPTED",
    outboxState: "LEASED",
    outboxId,
    attemptNumber,
    acceptanceId: acceptanceEventId,
    eventId: acceptanceEventId,
    eventRevision: 1,
    operationType: "execution_start",
    schedulerNamespace: "scheduler-default",
    scheduledWindow: "window-001",
    sourceLedgerReceiptDigest: null,
  };
  const directoryAcceptanceDigest = await registryTerminalDirectoryAcceptanceDigest(directoryReceipt);
  const historicalReservation = {
    found: true,
    valid: true,
    ...linkage,
    registryLinkageDigest,
    reservationAssertionJti: "reservation-jti-attestor-worker",
    reservationKeyId: "reservationA",
    reservationDigest: reservationAssertionDigest,
    reservationAssertion,
    reservedAt,
  };
  return {
    scope: { tenantId, projectId, taskId, environment },
    ledgerReceipt,
    directoryReceipt,
    historicalReservation,
    directoryAcceptanceDigest,
    reservationPublicKeys: {
      reservationA: {
        crv: reservationSigner.publicJwk.crv,
        ext: true,
        key_ops: ["verify"],
        kty: reservationSigner.publicJwk.kty,
        x: reservationSigner.publicJwk.x,
      },
    },
    reservationKeyStatus: { reservationA: { status: "active" } },
  };
}

async function makeAttestorKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateJwk: {
      crv: privateJwk.crv, d: privateJwk.d, ext: true, key_ops: ["sign"],
      kty: privateJwk.kty, x: privateJwk.x,
    },
    publicKeys: {
      terminalA: {
        crv: publicJwk.crv, ext: true, key_ops: ["verify"],
        kty: publicJwk.kty, x: publicJwk.x,
      },
    },
    keyStatus: { terminalA: { status: "active" } },
  };
}

function createRegistryNamespace() {
  const rows = new Map();
  return {
    idFromName: value => value,
    get: operationId => ({
      reserveIssuance: async ({ evidenceDigest, nowMs, ttlSeconds }) => {
        const current = rows.get(operationId);
        if (current && current.evidenceDigest !== evidenceDigest) {
          throw Object.assign(new Error("conflict"), { code: "REGISTRY_TERMINAL_ATTESTOR_EVIDENCE_CONFLICT" });
        }
        if (current && current.expiresAt > nowMs) return { ...current, existing: Boolean(current.assertion) };
        const generation = current ? current.generation + 1 : 1;
        const next = {
          found: true,
          existing: false,
          evidenceDigest,
          generation,
          jti: "rta-test-" + generation,
          issuedAt: nowMs,
          expiresAt: nowMs + ttlSeconds * 1000,
          assertion: null,
          assertionDigest: null,
        };
        rows.set(operationId, next);
        return { ...next };
      },
      commitIssuance: async input => {
        const current = rows.get(operationId);
        if (!current || current.evidenceDigest !== input.evidenceDigest ||
            current.generation !== input.generation || current.jti !== input.jti) {
          throw Object.assign(new Error("reservation mismatch"), { code: "REGISTRY_TERMINAL_ATTESTOR_RESERVATION_MISMATCH" });
        }
        if (current.assertion) return { ...current, existing: true };
        const next = { ...current, assertion: input.assertion, assertionDigest: input.assertionDigest };
        rows.set(operationId, next);
        return { ...next, existing: false };
      },
    }),
  };
}

function makeRequest(body, {
  clientId = accessClientId,
  clientSecret = accessClientSecret,
} = {}) {
  return new Request("https://registry-terminal-attestor.internal/v1/attest", {
    method: "POST",
    headers: {
      "cf-access-client-id": clientId,
      "cf-access-client-secret": clientSecret,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function makeEnv(evidence, attestorKey, overrides = {}) {
  const ledger = {
    getHistoricalRegistryAdmissionProof: async request => {
      assert.deepEqual(request, {
        taskId: evidence.scope.taskId,
        tenantId: evidence.scope.tenantId,
        projectId: evidence.scope.projectId,
      });
      return evidence.ledgerReceipt;
    },
  };
  const directory = {
    getRegistryOperationReceipt: async request => {
      assert.deepEqual(request, {
        operationId: evidence.ledgerReceipt.registryAdmissionProof.operationId,
        tenantId: evidence.scope.tenantId,
        environment: evidence.scope.environment,
        requestDigest: evidence.ledgerReceipt.registryAdmissionProof.registryOperationDigest,
      });
      return evidence.directoryReceipt;
    },
    getHistoricalRegistryAdmissionReservation: async request => {
      assert.deepEqual(request, {
        admissionId: evidence.ledgerReceipt.registryAdmissionProof.admissionId,
        tenantId: evidence.scope.tenantId,
      });
      return evidence.historicalReservation;
    },
  };
  return {
    TENANT_REGISTRY_ENVIRONMENT: evidence.scope.environment,
    REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_ID: accessClientId,
    REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_SECRET: accessClientSecret,
    REGISTRY_TERMINAL_ATTESTOR_KEY_ID: "terminalA",
    REGISTRY_TERMINAL_ATTESTOR_PRIVATE_JWK: JSON.stringify(attestorKey.privateJwk),
    TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS: JSON.stringify(evidence.reservationPublicKeys),
    TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS: JSON.stringify(evidence.reservationKeyStatus),
    ORCHESTRATOR_LEDGER: {
      idFromName: name => name,
      get: () => ledger,
    },
    TENANT_DIRECTORY: {
      idFromName: name => name,
      get: () => directory,
    },
    REGISTRY_TERMINAL_ATTESTATIONS: createRegistryNamespace(),
    ...overrides,
  };
}

test("attests only server-fetched valid Ledger and Directory evidence and returns a verifiable independent assertion", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const env = makeEnv(evidence, attestorKey);
  const response = await worker.fetch(makeRequest({
    tenantId: evidence.scope.tenantId,
    projectId: evidence.scope.projectId,
    taskId: evidence.scope.taskId,
  }), env);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.found, true);
  assert.equal(result.valid, true);
  assert.equal(result.assertionDigest, await sha256Canonical({ assertion: result.assertion }));
  const proof = evidence.ledgerReceipt.registryAdmissionProof;
  const verified = await verifyRegistryTerminalAttestation(
    result.assertion,
    attestorKey.publicKeys,
    attestorKey.keyStatus,
    {
      environment: evidence.scope.environment,
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
      operationId: proof.operationId,
      outboxId: proof.outboxId,
      admissionId: proof.admissionId,
      attemptNumber: proof.attemptNumber,
      terminalState: "COMPLETED",
      ledgerReceiptDigest: evidence.ledgerReceipt.receiptDigest,
      directoryAcceptanceDigest: evidence.directoryAcceptanceDigest,
      directoryAcceptanceEventId: evidence.directoryReceipt.eventId,
      registryLinkageDigest: proof.registryLinkageDigest,
    },
  );
  assert.equal(verified.keyId, "terminalA");
});

test("rejects unauthenticated and extra-field requests before reading evidence", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const env = makeEnv(evidence, attestorKey);
  const unauthorized = await worker.fetch(makeRequest({
    tenantId: evidence.scope.tenantId,
    projectId: evidence.scope.projectId,
    taskId: evidence.scope.taskId,
  }, { clientId: "", clientSecret: "" }), env);
  assert.equal(unauthorized.status, 401);
  const extraField = await worker.fetch(makeRequest({
    tenantId: evidence.scope.tenantId,
    projectId: evidence.scope.projectId,
    taskId: evidence.scope.taskId,
    assertion: "caller-controlled",
  }), env);
  assert.equal(extraField.status, 400);
});

test("fails closed when Directory historical reservation evidence is unavailable", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const env = makeEnv(evidence, attestorKey);
  env.TENANT_DIRECTORY.get = () => ({
    getRegistryOperationReceipt: async () => evidence.directoryReceipt,
    getHistoricalRegistryAdmissionReservation: async () => ({ found: false, valid: false }),
  });
  const response = await worker.fetch(makeRequest({
    tenantId: evidence.scope.tenantId,
    projectId: evidence.scope.projectId,
    taskId: evidence.scope.taskId,
  }), env);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "registry_terminal_evidence_invalid" });
});

test("fetches evidence only through the source-account HTTPS Gateway and signs it with the independent key", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const gatewayUrl = "https://evidence.example.test/internal/registry-terminal-evidence";
  const gatewayClientId = "source-gateway-client-id";
  const gatewayClientSecret = "source-gateway-client-secret-0123456789";
  const env = {
    TENANT_REGISTRY_ENVIRONMENT: evidence.scope.environment,
    REGISTRY_TERMINAL_ATTESTOR_HOST: "attestor.example.test",
    REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_ID: accessClientId,
    REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_SECRET: accessClientSecret,
    REGISTRY_TERMINAL_ATTESTOR_KEY_ID: "terminalA",
    REGISTRY_TERMINAL_ATTESTOR_PRIVATE_JWK: JSON.stringify(attestorKey.privateJwk),
    REGISTRY_TERMINAL_ATTESTATIONS: createRegistryNamespace(),
    REGISTRY_EVIDENCE_GATEWAY_URL: gatewayUrl,
    CLOUDFLARE_ACCESS_CLIENT_ID: gatewayClientId,
    CLOUDFLARE_ACCESS_CLIENT_SECRET: gatewayClientSecret,
    TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS: JSON.stringify(evidence.reservationPublicKeys),
    TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS: JSON.stringify(evidence.reservationKeyStatus),
  };
  const originalFetch = globalThis.fetch;
  let gatewayCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    gatewayCalls += 1;
    assert.equal(String(input), gatewayUrl);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("cf-access-client-id"), gatewayClientId);
    assert.equal(headers.get("cf-access-client-secret"), gatewayClientSecret);
    assert.deepEqual(JSON.parse(init.body), {
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    });
    return new Response(JSON.stringify({
      ledgerReceipt: evidence.ledgerReceipt,
      directoryReceipt: evidence.directoryReceipt,
      historicalReservation: evidence.historicalReservation,
    }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  };
  try {
    const response = await worker.fetch(new Request(
      "https://attestor.example.test/v1/attest",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": "verified-by-cloudflare-access",
          "cf-access-client-id": accessClientId,
          "cf-access-client-secret": accessClientSecret,
        },
        body: JSON.stringify({
          tenantId: evidence.scope.tenantId,
          projectId: evidence.scope.projectId,
          taskId: evidence.scope.taskId,
        }),
      },
    ), env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(gatewayCalls, 1);
    assert.equal(result.found, true);
    assert.equal(result.valid, true);
    assert.equal(result.assertionDigest, await sha256Canonical({ assertion: result.assertion }));
    const proof = evidence.ledgerReceipt.registryAdmissionProof;
    const verified = await verifyRegistryTerminalAttestation(
      result.assertion,
      attestorKey.publicKeys,
      attestorKey.keyStatus,
      {
        environment: evidence.scope.environment,
        tenantId: evidence.scope.tenantId,
        projectId: evidence.scope.projectId,
        taskId: evidence.scope.taskId,
        operationId: proof.operationId,
        outboxId: proof.outboxId,
        admissionId: evidence.ledgerReceipt.admissionId,
        attemptNumber: proof.attemptNumber,
        terminalState: "COMPLETED",
        ledgerReceiptDigest: evidence.ledgerReceipt.receiptDigest,
        directoryAcceptanceDigest: evidence.directoryAcceptanceDigest,
        directoryAcceptanceEventId: evidence.directoryReceipt.eventId,
        registryLinkageDigest: proof.registryLinkageDigest,
      },
    );
    assert.equal(verified.keyId, "terminalA");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

