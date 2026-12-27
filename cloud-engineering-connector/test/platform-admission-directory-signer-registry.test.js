import test from "node:test";
import assert from "node:assert/strict";
import directorySigner from "../platform-admission-directory-signer/worker.js";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { taskAdmissionRequestDigest, taskRegistryLinkageDigest } from "../orchestrator-admission.js";
import { createRegistryAdmissionReservationAssertion, verifyRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";

const TENANT_ID = "tenant-registry-signer";
const PROJECT_ID = "project-registry-signer";
const TASK_ID = "task-registry-signer";
const OPERATION_ID = "op-" + "a".repeat(64);
const OUTBOX_ID = "registry-outbox-signer-001";
const REGISTRY_OPERATION_DIGEST = "b".repeat(64);

function encodeBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

async function makeFixture({ expiredLease = false, contextValid = true, receiptTamper = false, reserveFailure = false } = {}) {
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
    reservation: { found: false },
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
  const expected = {
    ...expectedBase,
    admissionMode: "scheduler_registry",
    registryLinkageDigest,
  };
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
  const preflightRequestDigest = await taskAdmissionRequestDigest(expectedBase);
  const preflightClaims = {
    ...schedulerClaims,
    requestDigest: preflightRequestDigest,
    jti: "scheduler-proof-registry-signer-preflight-001",
  };
  const preflightInput = "psa1.scheduler-key-01." +
    encodeBase64Url(new TextEncoder().encode(canonicalJson(preflightClaims)));
  const preflightSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, schedulerPair.privateKey, new TextEncoder().encode(preflightInput),
  ));
  const preflightAssertion = preflightInput + "." + encodeBase64Url(preflightSignature);

  const directoryPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const directoryPrivate = await crypto.subtle.exportKey("jwk", directoryPair.privateKey);
  const directoryPublic = await crypto.subtle.exportKey("jwk", directoryPair.publicKey);
  delete directoryPrivate.alg;
  delete directoryPublic.alg;
  delete directoryPublic.d;
  const directoryKid = "directory-key-01";

  const reservationPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const reservationPrivate = await crypto.subtle.exportKey("jwk", reservationPair.privateKey);
  const reservationPublic = await crypto.subtle.exportKey("jwk", reservationPair.publicKey);
  delete reservationPrivate.alg;
  delete reservationPublic.alg;
  delete reservationPublic.d;
  const reservationKid = "reservation-key-01";
  const reservationClaims = !expiredLease ? {
    v: 1,
    iss: "platform-admission-directory-signer",
    aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer",
    operation: "reserveRegistryAdmission",
    tenantId: context.tenantId,
    projectId: context.projectId,
    taskId: context.taskId,
    environment: context.environment,
    admissionId: expected.admissionId,
    operationId: context.operationId,
    outboxId: context.outboxId,
    attemptNumber: context.attemptNumber,
    registryOperationDigest: context.registryOperationDigest,
    registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
    registryLinkageDigest,
    claimRequestId: context.claimRequestId,
    claimPrincipal: context.claimPrincipal,
    claimGeneration: context.claimGeneration,
    claimAssertionJti: context.claimAssertionJti,
    claimLeaseUntil: context.claimLeaseUntil,
    jti: "reservation-jti-001",
    iat: now,
    exp: Math.min(now + 20, Math.floor(context.claimLeaseUntil / 1000)),
  } : null;
  const persistedReservationAssertion = reservationClaims
    ? await createRegistryAdmissionReservationAssertion(reservationPrivate, reservationKid, reservationClaims)
    : null;
  let contextReads = 0;
  let receiptReads = 0;
  let reservationCalls = 0;
  let capturedReservation = null;
  let expectedDirectoryOutboxId = OUTBOX_ID;

  const directoryStub = {
    async getActiveMembership(input) {
      assert.deepEqual(input, { tenantId: TENANT_ID, principalId: expected.principalId });
      return {
        tenantId: TENANT_ID,
        principalId: expected.principalId,
        membershipId: "membership-registry-signer-001",
        version: 2,
        status: "active",
      };
    },
    async authorizeProjectAction(input) {
      assert.deepEqual(input, {
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        principalId: expected.principalId,
        action: "task.create",
        resourceDigest: expected.resourceDigest,
        expectedMembershipVersion: 2,
      });
      return {
        effect: "allow",
        principalId: expected.principalId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        action: "task.create",
        resourceDigest: expected.resourceDigest,
        membershipId: "membership-registry-signer-001",
        membershipVersion: 2,
        policyScopeEpoch: 4,
        policyRuleVersion: 6,
        policyRuleResourceDigest: "*",
        decisionId: "policy-decision-registry-signer-001",
      };
    },
    async getRegistryAdmissionReservationContext(input) {
      contextReads += 1;
      assert.deepEqual(input, {
        attemptNumber: 1,
        environment: "staging",
        operationId: OPERATION_ID,
        outboxId: expectedDirectoryOutboxId,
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
      const stored = context.reservation.found === true
        ? context.reservation
        : {
            found: true,
            admissionId: expected.admissionId,
            registryLinkageDigest,
            registryOperationDigest: REGISTRY_OPERATION_DIGEST,
            registryAcceptanceReceiptDigest: claims.registryAcceptanceReceiptDigest,
            claimRequestId: context.claimRequestId,
            claimPrincipal: context.claimPrincipal,
            claimGeneration: context.claimGeneration,
            claimAssertionJti: context.claimAssertionJti,
            claimLeaseUntil: context.claimLeaseUntil,
            reservationAssertionJti: claims.jti,
            reservationKeyId: reservationKid,
            reservationAssertion: input.assertion,
            reservedAt: Date.now(),
          };
      context.reservation = stored;
      return {
        reserved: true,
        replay: reservationCalls > 1 || stored.reservationAssertion !== input.assertion,
        admissionId: expected.admissionId,
        operationId: OPERATION_ID,
        outboxId: OUTBOX_ID,
        attemptNumber: 1,
        registryOperationDigest: REGISTRY_OPERATION_DIGEST,
        registryAcceptanceReceiptDigest: claims.registryAcceptanceReceiptDigest,
        registryLinkageDigest: claims.registryLinkageDigest,
        claimRequestId: context.claimRequestId,
        claimGeneration: context.claimGeneration,
        claimAssertionJti: context.claimAssertionJti,
        claimLeaseUntil: context.claimLeaseUntil,
        reservationAssertionJti: stored.reservationAssertionJti,
        reservationKeyId: stored.reservationKeyId,
        reservationAssertion: stored.reservationAssertion,
        reservedAt: stored.reservedAt,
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
    PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS: JSON.stringify({ [directoryKid]: directoryPrivate }),
    PLATFORM_ADMISSION_DIRECTORY_ACTIVE_KID: directoryKid,
    PLATFORM_ADMISSION_DIRECTORY_KEY_STATUS: JSON.stringify({ [directoryKid]: { status: "active" } }),
    PLATFORM_ADMISSION_DIRECTORY_KEYSET_VERSION: "1",
    PLATFORM_ADMISSION_REGISTRY_RESERVATION_PRIVATE_KEYS: JSON.stringify({ [reservationKid]: reservationPrivate }),
    PLATFORM_ADMISSION_REGISTRY_RESERVATION_PUBLIC_KEYS: JSON.stringify({ [reservationKid]: reservationPublic }),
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
    preflightBody: {
      expected: expectedBase,
      registryAdmission: { operationId: OPERATION_ID, outboxId: OUTBOX_ID, attemptNumber: 1, requestDigest: REGISTRY_OPERATION_DIGEST },
      schedulerAssertion: preflightAssertion,
    },
    expected,
    calls: () => ({ contextReads, receiptReads, reservationCalls }),
    expectOutboxId: value => { expectedDirectoryOutboxId = value; },
    context: () => context,
    captured: () => capturedReservation,
    acceptanceReceiptDigest,
    registryLinkageDigest,
    persistedReservationAssertion,
    reservationPublic,
    reservationKid,
    directoryPublic,
  };
}

async function post(fixture, body = fixture.body, env = fixture.env) {
  return directorySigner.fetch(new Request(
    "https://directory-signer.internal/internal/v1/reserve-registry-admission",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  ), env);
}

async function postPrepare(fixture, body = fixture.preflightBody, env = fixture.env) {
  return directorySigner.fetch(new Request(
    "https://directory-signer.internal/internal/v1/prepare-registry-admission",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  ), env);
}

async function postAuthorizeRegistry(fixture, body = fixture.body, env = fixture.env) {
  return directorySigner.fetch(new Request(
    "https://directory-signer.internal/internal/v1/authorize-registry",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  ), env);
}

test("rejects Registry authorization until a persisted Directory reservation exists", async () => {
  const fixture = await makeFixture();
  const response = await postAuthorizeRegistry(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_RESERVATION_REQUIRED");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 0 });
});

test("authorizes task creation only after verifying the persisted Registry reservation and binds its digest into the Directory receipt", async () => {
  const fixture = await makeFixture();
  const reserved = await post(fixture);
  assert.equal(reserved.status, 201);
  const response = await postAuthorizeRegistry(fixture);
  assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.issuer, "tenant-directory");
  assert.match(result.directoryReceiptDigest, /^[a-f0-9]{64}$/);
  const parts = result.directoryReceipt.split(".");
  assert.equal(parts.length, 4);
  const payload = JSON.parse(Buffer.from(parts[2], "base64url").toString("utf8"));
  assert.equal(payload.registryLinkageDigest, fixture.registryLinkageDigest);
  assert.ok(payload.exp <= Math.floor(fixture.context().claimLeaseUntil / 1000));
  assert.equal(payload.requestDigest, await taskAdmissionRequestDigest(fixture.expected));
  assert.equal(payload.decision, "allow");
  const key = await crypto.subtle.importKey(
    "jwk", fixture.directoryPublic, { name: "Ed25519" }, false, ["verify"],
  );
  const valid = await crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    Buffer.from(parts[3], "base64url"),
    new TextEncoder().encode(parts.slice(0, 3).join(".")),
  );
  assert.equal(valid, true);
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(result.directoryReceipt),
  ));
  assert.equal(result.directoryReceiptDigest, Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""));
  assert.deepEqual(fixture.calls(), { contextReads: 2, receiptReads: 2, reservationCalls: 1 });
});

test("rejects Registry authorization when the claim lease expires after reservation", async () => {
  const fixture = await makeFixture();
  const reserved = await post(fixture);
  assert.equal(reserved.status, 201);
  fixture.context().claimLeaseUntil = Date.now() - 1;
  const response = await postAuthorizeRegistry(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
});

test("prepares the authoritative Registry linkage digest without mutating the Directory reservation", async () => {
  const fixture = await makeFixture();
  const response = await postPrepare(fixture);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    prepared: true,
    admissionId: fixture.expected.admissionId,
    tenantId: TENANT_ID,
    operationId: OPERATION_ID,
    outboxId: OUTBOX_ID,
    attemptNumber: 1,
    registryAcceptanceReceiptDigest: fixture.acceptanceReceiptDigest,
    registryLinkageDigest: fixture.registryLinkageDigest,
    claimGeneration: 3,
    claimLeaseUntil: fixture.context().claimLeaseUntil,
  });
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 0 });
});

test("rejects a mismatched Registry operation scope during read-only preparation", async () => {
  const fixture = await makeFixture();
  const body = {
    ...fixture.preflightBody,
    registryAdmission: { ...fixture.preflightBody.registryAdmission, outboxId: "registry-outbox-substituted" },
  };
  fixture.expectOutboxId("registry-outbox-substituted");
  const response = await postPrepare(fixture, body);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 0, reservationCalls: 0 });
});

test("rejects an expired Directory claim lease during read-only Registry preparation", async () => {
  const fixture = await makeFixture({ expiredLease: true });
  const response = await postPrepare(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 0, reservationCalls: 0 });
});

test("rejects a tampered TenantRegistry acceptance receipt during read-only Registry preparation", async () => {
  const fixture = await makeFixture({ receiptTamper: true });
  const response = await postPrepare(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 0 });
});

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
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 1 });
});

test("keeps exact reservation replay idempotent while reissuing a short-lived assertion", async () => {
  const fixture = await makeFixture();
  assert.equal((await post(fixture)).status, 201);
  const replay = await post(fixture);
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).replay, true);
  assert.equal(fixture.calls().reservationCalls, 2);
});

test("rejects a malformed persisted Directory reservation context before reading Registry state", async () => {
  const fixture = await makeFixture();
  const context = fixture.context();
  context.reservation = {
    found: true,
    admissionId: fixture.expected.admissionId,
    registryLinkageDigest: "b".repeat(64),
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    registryAcceptanceReceiptDigest: "c".repeat(64),
    claimRequestId: "registry-claim-request-001",
    claimPrincipal: "orchestrator-ledger",
    claimGeneration: 3,
    claimAssertionJti: "registry-claim-jti-001",
    claimLeaseUntil: Date.now() + 60_000,
    reservationAssertionJti: "reservation-jti-001",
    reservationKeyId: "reservation-key-01",
    reservationAssertion: "not-a-valid-assertion",
    reservedAt: Date.now(),
    unexpected: true,
  };
  const response = await post(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 0, reservationCalls: 0 });
});

test("accepts a complete persisted reservation context only when its linkage matches the current acceptance receipt", async () => {
  const fixture = await makeFixture();
  const context = fixture.context();
  context.reservation = {
    found: true,
    admissionId: fixture.expected.admissionId,
    registryLinkageDigest: fixture.expected.registryLinkageDigest,
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    registryAcceptanceReceiptDigest: fixture.acceptanceReceiptDigest,
    claimRequestId: "registry-claim-request-001",
    claimPrincipal: "orchestrator-ledger",
    claimGeneration: 3,
    claimAssertionJti: "registry-claim-jti-001",
    claimLeaseUntil: context.claimLeaseUntil,
    reservationAssertionJti: "reservation-jti-001",
    reservationKeyId: "reservation-key-01",
    reservationAssertion: fixture.persistedReservationAssertion,
    reservedAt: Date.now(),
  };
  const response = await post(fixture);
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.reserved, true);
  assert.equal(result.replay, true);
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 1 });
});

test("rejects persisted reservation claim-generation or linkage substitution", async () => {
  for (const mutate of [
    reservation => { reservation.claimGeneration += 1; },
    reservation => { reservation.registryLinkageDigest = "e".repeat(64); },
  ]) {
    const fixture = await makeFixture();
    const context = fixture.context();
    context.reservation = {
      found: true,
      admissionId: fixture.expected.admissionId,
      registryLinkageDigest: fixture.expected.registryLinkageDigest,
      registryOperationDigest: REGISTRY_OPERATION_DIGEST,
      registryAcceptanceReceiptDigest: fixture.acceptanceReceiptDigest,
      claimRequestId: context.claimRequestId,
      claimPrincipal: context.claimPrincipal,
      claimGeneration: context.claimGeneration,
      claimAssertionJti: context.claimAssertionJti,
      claimLeaseUntil: context.claimLeaseUntil,
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: fixture.reservationKid,
      reservationAssertion: fixture.persistedReservationAssertion,
      reservedAt: Date.now(),
    };
    mutate(context.reservation);
    const response = await post(fixture);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_CLAIM_CONTEXT_INVALID");
    assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 0, reservationCalls: 0 });
  }
});

test("rejects a tampered persisted reservation signature before re-reserving", async () => {
  const fixture = await makeFixture();
  const context = fixture.context();
  const parts = fixture.persistedReservationAssertion.split(".");
  const signature = parts[3];
  parts[3] = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  context.reservation = {
    found: true,
    admissionId: fixture.expected.admissionId,
    registryLinkageDigest: fixture.expected.registryLinkageDigest,
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    registryAcceptanceReceiptDigest: fixture.acceptanceReceiptDigest,
    claimRequestId: context.claimRequestId,
    claimPrincipal: context.claimPrincipal,
    claimGeneration: context.claimGeneration,
    claimAssertionJti: context.claimAssertionJti,
    claimLeaseUntil: context.claimLeaseUntil,
    reservationAssertionJti: "reservation-jti-001",
    reservationKeyId: fixture.reservationKid,
    reservationAssertion: parts.join("."),
    reservedAt: Date.now(),
  };
  const response = await post(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 0 });
});

test("rejects a persisted reservation bound to a different Registry acceptance receipt", async () => {
  const fixture = await makeFixture();
  const context = fixture.context();
  context.reservation = {
    found: true,
    admissionId: fixture.expected.admissionId,
    registryLinkageDigest: fixture.expected.registryLinkageDigest,
    registryOperationDigest: REGISTRY_OPERATION_DIGEST,
    registryAcceptanceReceiptDigest: "d".repeat(64),
    claimRequestId: "registry-claim-request-001",
    claimPrincipal: "orchestrator-ledger",
    claimGeneration: 3,
    claimAssertionJti: "registry-claim-jti-001",
    claimLeaseUntil: context.claimLeaseUntil,
    reservationAssertionJti: "reservation-jti-001",
    reservationKeyId: "reservation-key-01",
    reservationAssertion: fixture.persistedReservationAssertion,
    reservedAt: Date.now(),
  };
  const response = await post(fixture);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_RESERVATION_CONTEXT_MISMATCH");
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 1, reservationCalls: 0 });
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
  assert.deepEqual(fixture.calls(), { contextReads: 1, receiptReads: 0, reservationCalls: 0 });
});

test("does not report success when the final durable reservation step fails", async () => {
  const fixture = await makeFixture({ reserveFailure: true });
  const response = await post(fixture);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "TENANT_DIRECTORY_RESERVATION_UNAVAILABLE");
  assert.equal(fixture.calls().reservationCalls, 1);
});

test("fails closed when the Directory key-separation keyset is missing or malformed", async () => {
  for (const value of [undefined, "{", JSON.stringify({ "directory-key-01": {} })]) {
    const fixture = await makeFixture();
    const env = { ...fixture.env };
    if (value === undefined) delete env.PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS;
    else env.PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS = value;
    const response = await post(fixture, fixture.body, env);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED");
    assert.equal(fixture.calls().reservationCalls, 0);
  }
});

test("fails closed when the Scheduler key-separation keyset is malformed", async () => {
  const fixture = await makeFixture();
  const env = { ...fixture.env, PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS: "{" };
  const response = await post(fixture, fixture.body, env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "REGISTRY_RESERVATION_SIGNER_NOT_CONFIGURED");
  assert.equal(fixture.calls().reservationCalls, 0);
});

test("rejects reservation signing-key reuse with either Directory or Scheduler key material", async () => {
  const fixture = await makeFixture();
  const env = { ...fixture.env };
  const reservationPrivate = JSON.parse(env.PLATFORM_ADMISSION_REGISTRY_RESERVATION_PRIVATE_KEYS)["reservation-key-01"];
  env.PLATFORM_ADMISSION_DIRECTORY_PRIVATE_KEYS = JSON.stringify({
    "directory-key-01": reservationPrivate,
  });
  const response = await post(fixture, fixture.body, env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "REGISTRY_RESERVATION_SIGNER_KEY_REUSE");
  assert.equal(fixture.calls().reservationCalls, 0);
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
