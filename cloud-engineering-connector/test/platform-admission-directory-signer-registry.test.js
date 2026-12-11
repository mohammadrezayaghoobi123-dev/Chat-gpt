import test from "node:test";
import assert from "node:assert/strict";
import directorySigner from "../platform-admission-directory-signer/worker.js";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { taskAdmissionRequestDigest, taskRegistryLinkageDigest } from "../orchestrator-admission.js";
import { verifyRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";

const TENANT_ID = "tenant-registry-signer";
const PROJECT_ID = "project-registry-signer";
const TASK_ID = "task-registry-signer";
const OPERATION_ID = "op-" + "a".repeat(64);
const OUTBOX_ID = "registry-outbox-signer-001";
const REGISTRY_OPERATION_DIGEST = "b".repeat(64);

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeFixture({
  expiredLease = false, contextValid = true, receiptTamper = false,
  reserveFailure = false, existingReservation = false,
} = {}) {
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  const leaseUntil = expiredLease ? nowMs - 1000 : nowMs + 60_000;
  const expectedBase = {
    principalId: "service:shared-mcp-bearer",
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    taskDigest: "1".repeat(64),
    action: "task.create",
    resourceDigest: "2".repeat(64),
    idempotencyKeyDigest: "3".repeat(64),
    inputHash: "4".repeat(64),
    admissionId: "admission-registry-signer-001",
  };
  const registryAdmissionId = "pa-" + OPERATION_ID.slice(3);
  const eventId = "tr-acceptance-registry-signer-001";
  const eventCreatedAt = nowMs;
  const expectedResult = {
    accepted: true,
    tenantId: TENANT_ID,
    environment: "staging",
    operationId: OPERATION_ID,
    operationType: "execution_start",
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    schedulerNamespace: "scheduler-registry-signer",
    scheduledWindow: "window-registry-signer",
    attemptNumber: 1,
    permitJti: "registry-permit-jti-001",
    requestDigest: REGISTRY_OPERATION_DIGEST,
    tenantRevision: 2,
    pauseEpoch: 0,
    policyVersion: "policy-v1",
    permitKeyPolicyRevision: 1,
    permitSigningEnabled: false,
    permitIssued: false,
    scopeLocked: true,
    admissionId: registryAdmissionId,
    eventId,
  };
  const acceptanceEvent = {
    eventId,
    aggregateId: TENANT_ID + ":" + OPERATION_ID,
    aggregateRevision: 1,
    eventType: "tenant.permit.admission.reserved",
    fromState: null,
    toState: "RESERVED",
    actorOrServiceIdentity: "tenant-registry-permit-admitter",
    assertionJti: "registry-control-assertion-jti-001",
    reasonCode: "permit_admission_reserved",
    requestDigest: REGISTRY_OPERATION_DIGEST,
    createdAt: eventCreatedAt,
  };
  const changeReceipt = {
    changeId: registryAdmissionId,
    requestDigest: "c".repeat(64),
    eventId,
    result: expectedResult,
    createdAt: eventCreatedAt,
  };
  const receiptPayload = {
    v: 1,
    type: "tenant-registry.permit-admission.acceptance",
    admissionId: registryAdmissionId,
    tenantId: TENANT_ID,
    environment: "staging",
    operationId: OPERATION_ID,
    operationType: "execution_start",
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    schedulerNamespace: "scheduler-registry-signer",
    scheduledWindow: "window-registry-signer",
    attemptNumber: 1,
    permitJti: expectedResult.permitJti,
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    tenantRevision: 2,
    pauseEpoch: 0,
    policyVersion: "policy-v1",
    permitKeyPolicyRevision: 1,
    acceptanceEvent,
    changeReceipt,
  };
  const acceptanceReceiptDigest = await sha256Canonical(receiptPayload);
  const receipt = { found: true, valid: true, ...receiptPayload, acceptanceReceiptDigest };
  if (receiptTamper) receipt.acceptanceReceiptDigest = "f".repeat(64);

  const context = {
    found: true,
    valid: contextValid,
    tenantId: TENANT_ID,
    environment: "staging",
    operationId: OPERATION_ID,
    operationType: "execution_start",
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    schedulerNamespace: "scheduler-registry-signer",
    scheduledWindow: "window-registry-signer",
    outboxId: OUTBOX_ID,
    attemptNumber: 1,
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    claimRequestId: "registry-claim-request-001",
    claimPrincipal: "orchestrator-ledger",
    claimGeneration: 3,
    claimAssertionJti: "registry-claim-jti-001",
    claimLeaseUntil: leaseUntil,
    claimEventId: "registry-claim-event-001",
  };
  const linkage = {
    linkageVersion: 1,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    environment: "staging",
    admissionId: expectedBase.admissionId,
    operationId: OPERATION_ID,
    outboxId: OUTBOX_ID,
    attemptNumber: 1,
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
    claimRequestId: context.claimRequestId,
    claimPrincipal: context.claimPrincipal,
    claimGeneration: context.claimGeneration,
    claimAssertionJti: context.claimAssertionJti,
    claimLeaseUntil: context.claimLeaseUntil,
  };
  const registryLinkageDigest = await taskRegistryLinkageDigest(linkage);
  const reservationRecord = {
    found: true, valid: true, ...linkage, registryLinkageDigest, reservedAt: nowMs - 1000,
  };
  const expected = { ...expectedBase, registryLinkageDigest };
  const requestDigest = await taskAdmissionRequestDigest(expected);
  const schedulerPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const schedulerPublic = await crypto.subtle.exportKey("jwk", schedulerPair.publicKey);
  delete schedulerPublic.alg;
  delete schedulerPublic.d;
  const schedulerClaims = {
    v: 1,
    iss: "platform-scheduler",
    aud: "platform-admission-signer",
    sub: "orchestrator-scheduler",
    operation: "issueTaskAdmission",
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    admissionId: expected.admissionId,
    requestDigest,
    jti: "scheduler-proof-registry-signer-001",
    iat: now,
    exp: now + 120,
  };
  const schedulerInput = "psa1.scheduler-key-01." +
    encodeBase64Url(new TextEncoder().encode(canonicalJson(schedulerClaims)));
  const schedulerSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, schedulerPair.privateKey, new TextEncoder().encode(schedulerInput),
  ));
  const schedulerAssertion = schedulerInput + "." + encodeBase64Url(schedulerSignature);

  const reservationPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const reservationPrivate = await crypto.subtle.exportKey("jwk", reservationPair.privateKey);
  const reservationPublic = await crypto.subtle.exportKey("jwk", reservationPair.publicKey);
  delete reservationPrivate.alg;
  delete reservationPublic.alg;
  delete reservationPublic.d;
  const reservationKid = "reservation-key-01";
  let contextReads = 0;
  let receiptReads = 0;
  let reservationCalls = 0;
  let reservationReads = 0;
  let persistedReservation = existingReservation ? reservationRecord : null;
  let capturedReservation = null;

  const directoryStub = {
    async getRegistryAdmissionReservation(input) {
      reservationReads += 1;
      assert.deepEqual(input, { admissionId: expected.admissionId, tenantId: TENANT_ID });
      return persistedReservation ?? {
        found: false, valid: false, reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_NOT_FOUND",
      };
    },
    async getRegistryAdmissionReservationContext(input) {
      contextReads += 1;
      assert.deepEqual(input, {
        attemptNumber: 1,
        environment: "staging",
        operationId: OPERATION_ID,
        outboxId: OUTBOX_ID,
        requestDigest: REGISTRY_OPERATION_DIGEST,
        tenantId: TENANT_ID,
      });
      return context;
    },
    async reserveRegistryAdmission(input) {
      reservationCalls += 1;
      capturedReservation = input;
      if (reserveFailure) throw Object.assign(new Error("simulated persistence failure"), { code: "TENANT_DIRECTORY_STORAGE_UNAVAILABLE" });
      const claims = await verifyRegistryAdmissionReservationAssertion(
        input.assertion,
        { [reservationKid]: reservationPublic },
        { [reservationKid]: { status: "active" } },
        {
          admissionId: expected.admissionId,
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          taskId: TASK_ID,
          environment: "staging",
          operationId: OPERATION_ID,
          outboxId: OUTBOX_ID,
          attemptNumber: 1,
          registryOperationDigest: REGISTRY_OPERATION_DIGEST,
          registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
          registryLinkageDigest,
          claimRequestId: context.claimRequestId,
          claimPrincipal: context.claimPrincipal,
          claimGeneration: context.claimGeneration,
          claimAssertionJti: context.claimAssertionJti,
          claimLeaseUntil: context.claimLeaseUntil,
        },
      );
      persistedReservation = { ...reservationRecord, reservedAt: nowMs };
      return {
        reserved: true,
        replay: reservationCalls > 1,
        admissionId: expected.admissionId,
        operationId: OPERATION_ID,
        outboxId: OUTBOX_ID,
        attemptNumber: 1,
        registryOperationDigest: REGISTRY_OPERATION_DIGEST,
        registryAcceptanceReceiptDigest: claims.registryAcceptanceReceiptDigest,
        registryLinkageDigest: claims.registryLinkageDigest,
        claimRequestId: context.claimRequestId,
        claimGeneration: context.claimGeneration,
      };
    },
  };
  const tenantRegistryStub = {
    async getPermitAdmissionAcceptanceReceipt(input) {
      receiptReads += 1;
      assert.deepEqual(input, {
        tenantId: TENANT_ID,
        operationId: OPERATION_ID,
        requestDigest: REGISTRY_OPERATION_DIGEST,
      });
      return receipt;
    },
  };
  const env = {
    TENANT_REGISTRY_ENVIRONMENT: "staging",
    PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS: JSON.stringify({ "scheduler-key-01": schedulerPublic }),
    PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS: JSON.stringify({ "scheduler-key-01": { status: "active" } }),
    PLATFORM_ADMISSION_REGISTRY_RESERVATION_PRIVATE_KEYS: JSON.stringify({ [reservationKid]: reservationPrivate }),
    PLATFORM_ADMISSION_REGISTRY_RESERVATION_ACTIVE_KID: reservationKid,
    PLATFORM_ADMISSION_REGISTRY_RESERVATION_KEY_STATUS: JSON.stringify({ [reservationKid]: { status: "active" } }),
    PLATFORM_ADMISSION_REGISTRY_RESERVATION_KEYSET_VERSION: "1",
    TENANT_DIRECTORY: {
      idFromName: value => value,
      get: value => {
        assert.equal(value, TENANT_ID);
        return directoryStub;
      },
    },
    TENANT_REGISTRY: {
      idFromName: value => value,
      get: value => {
        assert.equal(value, "staging");
        return tenantRegistryStub;
      },
    },
  };
  return {
    env,
    body: {
      expected,
      registryAdmission: { operationId: OPERATION_ID, outboxId: OUTBOX_ID, attemptNumber: 1, requestDigest: REGISTRY_OPERATION_DIGEST },
      schedulerAssertion,
    },
    expected,
    calls: () => ({ contextReads, receiptReads, reservationCalls, reservationReads }),
    captured: () => capturedReservation,
    acceptanceReceiptDigest,
    registryLinkageDigest,
  };
}

async function post(fixture, body = fixture.body, env = fixture.env) {
  return directorySigner.fetch(new Request(
    "https://directory-signer.internal/internal/v1/reserve-registry-admission",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  ), env);
}

test("retrieves both authoritative records, verifies the linkage and reserves with an independent Ed25519 assertion", async () => {
  const fixture = await makeFixture();
  const response = await post(fixture);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    reserved: true,
    replay: false,
    admissionId: fixture.expected.admissionId,
    tenantId: TENANT_ID,
    operationId: OPERATION_ID,
    outboxId: OUTBOX_ID,
    attemptNumber: 1,
    registryAcceptanceReceiptDigest: fixture.acceptanceReceiptDigest,
    registryLinkageDigest: fixture.registryLinkageDigest,
    claimGeneration: 3,
    keyId: "reservation-key-01",
    keysetVersion: 1,
  });
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 1, reservationReads: 1 });
});

test("reuses the durable reservation on repeat requests without issuing a second assertion", async () => {
  const fixture = await makeFixture();
  assert.equal((await post(fixture)).status, 201);
  const replay = await post(fixture);
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).replay, true);
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 1, reservationReads: 2 });
});

test("replays a previously verified durable reservation after its claim lease expires", async () => {
  const fixture = await makeFixture({ expiredLease: true, existingReservation: true });
  const response = await post(fixture);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    reserved: true,
    replay: true,
    admissionId: fixture.expected.admissionId,
    tenantId: TENANT_ID,
    operationId: OPERATION_ID,
    outboxId: OUTBOX_ID,
    attemptNumber: 1,
    registryAcceptanceReceiptDigest: fixture.acceptanceReceiptDigest,
    registryLinkageDigest: fixture.registryLinkageDigest,
    claimGeneration: 3,
  });
  assert.deepEqual(fixture.calls(), { contextReads: 0, receiptReads: 0, reservationCalls: 0, reservationReads: 1 });
});

test("rejects a forged or altered TenantRegistry acceptance receipt before reservation", async () => {
  const fixture = await makeFixture({ receiptTamper: true });
  const response = await post(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID");
  assert.equal(fixture.calls().reservationCalls, 0);
});

test("rejects an altered Scheduler-bound Registry linkage digest before reservation", async () => {
  const fixture = await makeFixture();
  const body = { ...fixture.body, expected: { ...fixture.body.expected, registryLinkageDigest: "f".repeat(64) } };
  const response = await post(fixture, body);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "REGISTRY_LINKAGE_DIGEST_MISMATCH");
  assert.equal(fixture.calls().reservationCalls, 0);
});

test("rejects an expired Directory claim lease before reservation", async () => {
  const fixture = await makeFixture({ expiredLease: true });
  const response = await post(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
  assert.equal(fixture.calls().reservationCalls, 0);
});

test("rejects an unverified Directory context before reading or reserving Registry state", async () => {
  const fixture = await makeFixture({ contextValid: false });
  const response = await post(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 0, reservationCalls: 0, reservationReads: 1 });
});

test("does not report success when the final durable reservation step fails", async () => {
  const fixture = await makeFixture({ reserveFailure: true });
  const response = await post(fixture);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_RESERVATION_UNAVAILABLE");
  assert.equal(fixture.calls().reservationCalls, 1);
});

test("fails closed when the dedicated reservation signing key is absent", async () => {
  const fixture = await makeFixture();
  const env = { ...fixture.env };
  delete env.PLATFORM_ADMISSION_REGISTRY_RESERVATION_PRIVATE_KEYS;
  const response = await post(fixture, fixture.body, env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED");
  assert.equal(fixture.calls().reservationCalls, 0);
});
