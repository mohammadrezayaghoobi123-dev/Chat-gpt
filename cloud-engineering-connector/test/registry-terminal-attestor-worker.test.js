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

const accessIssuer = "https://masterbrain-attestor-test.cloudflareaccess.com";
const accessAudience = "registry-terminal-attestor-test-audience";
const accessSigningKeys = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const accessPublicJwk = {
  ...(await crypto.subtle.exportKey("jwk", accessSigningKeys.publicKey)),
  kid: "registry-attestor-test-key",
  alg: "RS256",
  use: "sig",
};
function encodeAccessSegment(value) {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}
async function createAccessJwt(overrides = {}) {
  const header = encodeAccessSegment({ alg: "RS256", typ: "JWT", kid: accessPublicJwk.kid });
  const now = Math.floor(Date.now() / 1000);
  const payload = encodeAccessSegment({
    iss: accessIssuer,
    aud: [accessAudience],
    exp: now + 300,
    iat: now,
    nbf: now - 5,
    type: "app",
    common_name: accessClientId,
    sub: "",
    ...overrides,
  });
  const signingInput = header + "." + payload;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    accessSigningKeys.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return signingInput + "." + encodeBase64Url(new Uint8Array(signature));
}
const validAccessJwt = await createAccessJwt();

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
  accessJwt = validAccessJwt,
  clientId = accessClientId,
  clientSecret = accessClientSecret,
} = {}) {
  const headers = {
    "cf-access-client-id": clientId,
    "cf-access-client-secret": clientSecret,
    "content-type": "application/json",
  };
  if (accessJwt) headers["cf-access-jwt-assertion"] = accessJwt;
  return new Request("https://attestor.example.test/v1/attest", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function makeEnv(evidence, attestorKey, overrides = {}) {
  const gatewayUrl = "https://evidence.example.test/internal/registry-terminal-evidence";
  const gatewayClientId = "source-gateway-client-id";
  const gatewayClientSecret = "source-gateway-client-secret-0123456789";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url === accessIssuer + "/cdn-cgi/access/certs") {
      return new Response(JSON.stringify({ keys: [accessPublicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/cdn-cgi/access/certs")) {
      return new Response("unavailable", { status: 503, headers: { "content-type": "text/plain" } });
    }
    const headers = new Headers(init.headers);
    const body = JSON.parse(init.body);
    calls.push({ url: String(input), method: init.method, redirect: init.redirect, body });
    assert.equal(String(input), gatewayUrl);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.equal(headers.get("cf-access-client-id"), gatewayClientId);
    assert.equal(headers.get("cf-access-client-secret"), gatewayClientSecret);
    assert.deepEqual(body, {
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    });
    const bundle = {
      ledgerReceipt: overrides.ledgerReceipt ?? evidence.ledgerReceipt,
      directoryReceipt: overrides.directoryReceipt ?? evidence.directoryReceipt,
      historicalReservation: overrides.historicalReservation ?? evidence.historicalReservation,
    };
    const gatewayResponse = overrides.gatewayResponse ?? { status: 200, body: bundle };
    return new Response(JSON.stringify(gatewayResponse.body), {
      status: gatewayResponse.status,
      headers: { "content-type": gatewayResponse.contentType ?? "application/json; charset=utf-8" },
    });
  };
  return {
    calls,
    restore() { globalThis.fetch = originalFetch; },
    env: {
      TENANT_REGISTRY_ENVIRONMENT: evidence.scope.environment,
      REGISTRY_TERMINAL_ATTESTOR_HOST: "attestor.example.test",
      REGISTRY_TERMINAL_ATTESTOR_ACCESS_ISSUER: accessIssuer,
      REGISTRY_TERMINAL_ATTESTOR_ACCESS_AUDIENCE: accessAudience,
      REGISTRY_TERMINAL_ATTESTOR_ACCESS_SERVICE_TOKEN_CLIENT_ID: accessClientId,
      REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_ID: accessClientId,
      REGISTRY_TERMINAL_ATTESTOR_ACCESS_CLIENT_SECRET: accessClientSecret,
      REGISTRY_TERMINAL_ATTESTOR_KEY_ID: "terminalA",
      REGISTRY_TERMINAL_ATTESTOR_PRIVATE_JWK: JSON.stringify(attestorKey.privateJwk),
      REGISTRY_TERMINAL_ATTESTOR_PUBLIC_KEYS: JSON.stringify(attestorKey.publicKeys),
      REGISTRY_TERMINAL_ATTESTOR_KEY_STATUS: JSON.stringify(attestorKey.keyStatus),
      REGISTRY_TERMINAL_ATTESTATIONS: createRegistryNamespace(),
      REGISTRY_EVIDENCE_GATEWAY_URL: gatewayUrl,
      CLOUDFLARE_ACCESS_CLIENT_ID: gatewayClientId,
      CLOUDFLARE_ACCESS_CLIENT_SECRET: gatewayClientSecret,
      TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS: JSON.stringify(evidence.reservationPublicKeys),
      TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS: JSON.stringify(evidence.reservationKeyStatus),
    },
  };
}

test("rejects a non-JSON content type before fetching evidence", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    const response = await worker.fetch(new Request(
      "https://attestor.example.test/v1/attest",
      {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "cf-access-jwt-assertion": validAccessJwt,
          "cf-access-client-id": accessClientId,
          "cf-access-client-secret": accessClientSecret,
        },
        body: JSON.stringify({
          tenantId: evidence.scope.tenantId,
          projectId: evidence.scope.projectId,
          taskId: evidence.scope.taskId,
        }),
      },
    ), setup.env);
    assert.equal(response.status, 415);
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("bounds streaming request reads and cancels an oversized body without content-length", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  let chunksDelivered = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      chunksDelivered += 1;
      controller.enqueue(new Uint8Array(1024));
      if (chunksDelivered === 10) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  try {
    const response = await worker.fetch(new Request(
      "https://attestor.example.test/v1/attest",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": validAccessJwt,
          "cf-access-client-id": accessClientId,
          "cf-access-client-secret": accessClientSecret,
        },
        body: stream,
        duplex: "half",
      },
    ), setup.env);
    assert.equal(response.status, 413);
    assert.ok(chunksDelivered < 10, "the worker must stop reading once the byte limit is crossed");
    assert.equal(cancelled, true);
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("fails closed on Evidence Gateway redirects", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey, {
    gatewayResponse: { status: 302, body: { location: "https://attacker.example.test/" } },
  });
  try {
    const response = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "evidence_unavailable" });
  } finally {
    setup.restore();
  }
});

test("rejects oversized Evidence Gateway responses before parsing or signing", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey, {
    gatewayResponse: {
      status: 200,
      body: {
        ledgerReceipt: "x".repeat(1_000_001),
        directoryReceipt: {},
        historicalReservation: {},
      },
    },
  });
  try {
    const response = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "registry_terminal_evidence_invalid" });
  } finally {
    setup.restore();
  }
});

test("attests only server-fetched valid Ledger and Directory evidence and returns a verifiable independent assertion", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    const response = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(setup.calls.length, 1);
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

    const replayResponse = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(replayResponse.status, 200);
    const replay = await replayResponse.json();
    assert.equal(replay.assertion, result.assertion);
    assert.equal(replay.assertionDigest, result.assertionDigest);
    assert.equal(setup.calls.length, 2);
  } finally {
    setup.restore();
  }
});

test("rejects a persisted attestation whose digest is valid but whose signature is invalid", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  const invalidAssertion = "rta1.terminalA.invalid.invalid";
  const invalidDigest = await sha256Canonical({ assertion: invalidAssertion });
  setup.env.REGISTRY_TERMINAL_ATTESTATIONS = {
    idFromName: value => value,
    get: () => ({
      reserveIssuance: async () => ({
        found: true,
        existing: true,
        generation: 1,
        jti: "rta-corrupt-record",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 900_000,
        assertion: invalidAssertion,
        assertionDigest: invalidDigest,
      }),
    }),
  };
  try {
    const response = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "attestor_registry_unavailable" });
  } finally {
    setup.restore();
  }
});

test("rejects unauthenticated and extra-field requests before reading the evidence Gateway", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    const unauthorized = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }, { accessJwt: "" }), setup.env);
    assert.equal(unauthorized.status, 401);
    const extraField = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
      assertion: "caller-controlled",
    }), setup.env);
    assert.equal(extraField.status, 400);
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("rejects a forged non-JWT Access assertion before fetching evidence", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    const response = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }, { accessJwt: "not.a.jwt" }), setup.env);
    assert.equal(response.status, 401);
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("rejects a correctly signed Access JWT with the wrong audience or service principal", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    for (const token of [
      await createAccessJwt({ aud: ["different-application-audience"] }),
      await createAccessJwt({ common_name: "attacker-controlled-client-id" }),
      await createAccessJwt({ iss: "https://attacker.cloudflareaccess.com" }),
    ]) {
      const response = await worker.fetch(makeRequest({
        tenantId: evidence.scope.tenantId,
        projectId: evidence.scope.projectId,
        taskId: evidence.scope.taskId,
      }, { accessJwt: token }), setup.env);
      assert.equal(response.status, 401);
    }
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("rejects expired and signature-tampered Access JWTs", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    const now = Math.floor(Date.now() / 1000);
    const expired = await createAccessJwt({ iat: now - 600, nbf: now - 600, exp: now - 120 });
    const parts = validAccessJwt.split(".");
    parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
    for (const token of [expired, parts.join(".")]) {
      const response = await worker.fetch(makeRequest({
        tenantId: evidence.scope.tenantId,
        projectId: evidence.scope.projectId,
        taskId: evidence.scope.taskId,
      }, { accessJwt: token }), setup.env);
      assert.equal(response.status, 401);
    }
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("fails closed when Access verifier configuration or signing keys are unavailable", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey);
  try {
    delete setup.env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_AUDIENCE;
    const missingConfig = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(missingConfig.status, 503);

    setup.env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_ISSUER = "https://unavailable.cloudflareaccess.com";
    setup.env.REGISTRY_TERMINAL_ATTESTOR_ACCESS_AUDIENCE = accessAudience;
    const unavailableKeys = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }, { accessJwt: await createAccessJwt({ iss: "https://unavailable.cloudflareaccess.com" }) }), setup.env);
    assert.equal(unavailableKeys.status, 503);
    assert.equal(setup.calls.length, 0);
  } finally {
    setup.restore();
  }
});

test("fails closed when Directory historical reservation evidence is unavailable", async () => {
  const evidence = await makeEvidence();
  const attestorKey = await makeAttestorKey();
  const setup = makeEnv(evidence, attestorKey, {
    historicalReservation: { found: false, valid: false },
  });
  try {
    const response = await worker.fetch(makeRequest({
      tenantId: evidence.scope.tenantId,
      projectId: evidence.scope.projectId,
      taskId: evidence.scope.taskId,
    }), setup.env);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "registry_terminal_evidence_invalid" });
  } finally {
    setup.restore();
  }
});