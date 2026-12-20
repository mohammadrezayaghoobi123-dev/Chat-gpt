import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { makeSignedRegistryTerminalReceiptFixture } from "./registry-terminal-receipt-fixture.js";

const keyId = "registryA";
const workerKeyId = "workerA";
const workerKeys = JSON.stringify({ [workerKeyId]: "a".repeat(64) });

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function prepareDirectory(tenantId) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  const registryKeys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const exportedPublicJwk = await crypto.subtle.exportKey("jwk", registryKeys.publicKey);
  const exportedPrivateJwk = await crypto.subtle.exportKey("jwk", registryKeys.privateKey);
  const directoryKeys = exportedPublicJwk;
  const privateJwk = exportedPrivateJwk;
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ENVIRONMENT = "staging";
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeys;
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS = JSON.stringify({ [keyId]: directoryKeys });
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
      [keyId]: { status: "active" },
    });
  });
  return { stub, privateJwk };
}

async function prepareClaim(stub, tenantId, leaseMs = 120_000) {
  const permitKeys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", permitKeys.publicKey));
  const publicKeySet = JSON.stringify({ registryA: encodeBase64Url(publicRaw) });
  const nowMs = Date.now();
  const operationPayload = {
    tenantId,
    projectId: "project-reservation-001",
    taskId: "task-reservation-001",
    operationType: "execution_start",
    schedulerNamespace: "scheduler-reservation",
    scheduledWindow: "window-reservation",
  };
  const requestDigest = await sha256Canonical(operationPayload);
  const identity = {
    environment: "staging", tenantId, operationType: operationPayload.operationType,
    schedulerNamespace: operationPayload.schedulerNamespace, scheduledWindow: operationPayload.scheduledWindow,
  };
  const identityDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(identity))));
  const operationId = "op-" + Array.from(identityDigest, byte => byte.toString(16).padStart(2, "0")).join("");
  const issuedAt = Math.floor(nowMs / 1000);
  const claims = {
    v: 1, iss: "tenant-registry", aud: "tenant-directory", purpose: "tenant-registry-operation",
    op: "acceptRegistryOperation", env: "staging", tenantId, projectId: operationPayload.projectId,
    taskId: operationPayload.taskId, operationType: operationPayload.operationType,
    schedulerNamespace: operationPayload.schedulerNamespace, scheduledWindow: operationPayload.scheduledWindow,
    operationId, permitId: "permit-reservation-001", attemptNumber: 1, tenantRevision: 1,
    pauseEpoch: 0, policyVersion: "policy-v1", permitKeyPolicyRevision: 1,
    requestDigest, iat: issuedAt, exp: issuedAt + 30, jti: "trp-jti-reservation-001",
  };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "trp1.registryA." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, permitKeys.privateKey, new TextEncoder().encode(signingInput),
  ));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS = publicKeySet;
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY = JSON.stringify({
      revision: 1, activeKid: "registryA", verifyOnlyUntil: {},
    });
  });
  const accepted = await stub.acceptRegistryOperation({
    permit: signingInput + "." + encodeBase64Url(signature),
    operationPayload,
  });
  const claimRequestId = "claim-reservation-001";
  const scope = {
    subject: "orchestrator-ledger", operation: "claimRegistryOperationOutbox",
    tenantId, projectId: operationPayload.projectId, taskId: operationPayload.taskId,
    operationId, attemptNumber: 1, environment: "staging", outboxId: accepted.outboxId,
    claimRequestId, requestDigest, leaseMs, nowMs,
  };
  const assertion = await createAgentWorkerAssertion(workerKeys, workerKeyId, scope);
  const claim = await stub.claimRegistryOperationOutbox({
    tenantId, environment: "staging", operationId, attemptNumber: 1,
    outboxId: accepted.outboxId, claimRequestId, requestDigest, leaseMs, assertion,
  });
  expect(claim.claimed).toBe(true);
  const claimAssertionJti = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
    "SELECT claim_assertion_jti FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
    accepted.outboxId,
  ).toArray()[0].claim_assertion_jti);
  return {
    tenantId, projectId: operationPayload.projectId, taskId: operationPayload.taskId,
    operationId, outboxId: accepted.outboxId, attemptNumber: 1, requestDigest,
    claimRequestId, claimPrincipal: "orchestrator-ledger", claimGeneration: claim.claimGeneration,
    claimAssertionJti, claimLeaseUntil: claim.leaseUntil,
  };
}

async function registryLinkageDigestForClaim(claim) {
  return sha256Canonical({
    admissionId: "admission-reservation-001",
    attemptNumber: claim.attemptNumber,
    claimAssertionJti: claim.claimAssertionJti,
    claimGeneration: claim.claimGeneration,
    claimLeaseUntil: claim.claimLeaseUntil,
    claimPrincipal: claim.claimPrincipal,
    claimRequestId: claim.claimRequestId,
    environment: "staging",
    linkageVersion: 1,
    operationId: claim.operationId,
    outboxId: claim.outboxId,
    projectId: claim.projectId,
    registryAcceptanceReceiptDigest: "a".repeat(64),
    registryOperationDigest: claim.requestDigest,
    taskId: claim.taskId,
    tenantId: claim.tenantId,
  });
}

async function makeReservationAssertion(privateJwk, claim, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const linkage = {
    admissionId: "admission-reservation-001",
    tenantId: claim.tenantId,
    projectId: claim.projectId,
    taskId: claim.taskId,
    environment: "staging",
    operationId: claim.operationId,
    outboxId: claim.outboxId,
    attemptNumber: claim.attemptNumber,
    registryOperationDigest: claim.requestDigest,
    registryAcceptanceReceiptDigest: "a".repeat(64),
    registryLinkageDigest: await registryLinkageDigestForClaim(claim),
    claimRequestId: claim.claimRequestId,
    claimPrincipal: claim.claimPrincipal,
    claimGeneration: claim.claimGeneration,
    claimAssertionJti: claim.claimAssertionJti,
    claimLeaseUntil: claim.claimLeaseUntil,
  };
  const claims = {
    v: 1, iss: "platform-admission-directory-signer", aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer", operation: "reserveRegistryAdmission",
    ...linkage, jti: "reservation-jti-001", iat: now, exp: now + 20, ...overrides,
  };
  return createRegistryAdmissionReservationAssertion(privateJwk, keyId, claims);
}

async function reserve(stub, assertion, claim) {
  return stub.reserveRegistryAdmission({
    admissionId: "admission-reservation-001",
    assertion,
    attemptNumber: claim.attemptNumber,
    operationId: claim.operationId,
    outboxId: claim.outboxId,
    tenantId: claim.tenantId,
  });
}

async function makeFollowUpClaimAssertion(claim, claimRequestId, leaseMs) {
  const nowMs = Date.now();
  return createAgentWorkerAssertion(workerKeys, workerKeyId, {
    subject: "orchestrator-ledger",
    operation: "claimRegistryOperationOutbox",
    tenantId: claim.tenantId,
    projectId: claim.projectId,
    taskId: claim.taskId,
    operationId: claim.operationId,
    outboxId: claim.outboxId,
    attemptNumber: claim.attemptNumber,
    environment: "staging",
    claimRequestId,
    requestDigest: claim.requestDigest,
    leaseMs,
    nowMs,
  });
}

describe("TenantDirectory Registry admission reservation", () => {
  it("pins the exact claim tuple and makes identical reservation replay idempotent", async () => {
    const tenantId = "tenant-registry-admission-reservation";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    const first = await reserve(stub, assertion, claim);
    expect(first).toMatchObject({
      reserved: true, replay: false, admissionId: "admission-reservation-001",
      operationId: claim.operationId, outboxId: claim.outboxId,
      claimRequestId: claim.claimRequestId, claimGeneration: 1,
    });
    const replay = await reserve(stub, assertion, claim);
    expect(replay).toMatchObject({
      reserved: true, replay: true, admissionId: "admission-reservation-001",
      registryLinkageDigest: await registryLinkageDigestForClaim(claim),
      claimRequestId: claim.claimRequestId,
      claimAssertionJti: claim.claimAssertionJti,
      claimLeaseUntil: claim.claimLeaseUntil,
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: keyId,
      reservationAssertion: assertion,
    });
    const context = await stub.getRegistryAdmissionReservationContext({
      tenantId: claim.tenantId,
      environment: "staging",
      operationId: claim.operationId,
      outboxId: claim.outboxId,
      attemptNumber: claim.attemptNumber,
      requestDigest: claim.requestDigest,
    });
    expect(context).toMatchObject({
      found: true,
      valid: true,
      claimRequestId: claim.claimRequestId,
      claimPrincipal: "orchestrator-ledger",
      claimGeneration: claim.claimGeneration,
      claimAssertionJti: claim.claimAssertionJti,
      reservation: {
        found: true,
        admissionId: "admission-reservation-001",
        registryLinkageDigest: await registryLinkageDigestForClaim(claim),
        claimRequestId: claim.claimRequestId,
        claimGeneration: claim.claimGeneration,
        claimAssertionJti: claim.claimAssertionJti,
        reservationAssertionJti: "reservation-jti-001",
        reservationKeyId: keyId,
        reservationAssertion: assertion,
      },
    });
    const state = await runInDurableObject(stub, instance => ({
      count: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one().count),
      ping: instance.ping(),
    }));
    expect(state.count).toBe(1);
    expect(state.ping).toMatchObject({ ok: true, schemaVersion: 17 });
  });

  it("rejects same admission ID with a changed linkage digest without mutating the reservation", async () => {
    const tenantId = "tenant-registry-admission-conflict";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const original = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, original, claim);
    const conflicting = await makeReservationAssertion(privateJwk, claim, {
      registryLinkageDigest: "c".repeat(64),
      jti: "reservation-jti-conflict",
    });
    await expect(reserve(stub, conflicting, claim))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_CONFLICT" });
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT registry_linkage_digest FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
      "admission-reservation-001",
    ).toArray()[0]);
    expect(row.registry_linkage_digest).toBe(await registryLinkageDigestForClaim(claim));
  });

  it("holds a reserved Outbox in LEASED and requires reconciliation after lease expiry", async () => {
    const tenantId = "tenant-registry-admission-fence";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId, 3000);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await new Promise(resolve => setTimeout(resolve, 3100));
    const followUpClaimRequestId = "claim-reservation-after-expiry";
    const followUpAssertion = await makeFollowUpClaimAssertion(claim, followUpClaimRequestId, 1000);
    const followUp = await stub.claimRegistryOperationOutbox({
      tenantId: claim.tenantId,
      environment: "staging",
      operationId: claim.operationId,
      attemptNumber: claim.attemptNumber,
      outboxId: claim.outboxId,
      claimRequestId: followUpClaimRequestId,
      requestDigest: claim.requestDigest,
      leaseMs: 1000,
      assertion: followUpAssertion,
    });
    expect(followUp).toMatchObject({
      claimed: false,
      reason: "REGISTRY_OUTBOX_RECONCILIATION_REQUIRED",
      claimGeneration: 1,
    });
    const outcome = await runInDurableObject(stub, instance => {
      try {
        instance.ctx.storage.sql.exec(
          "UPDATE tenant_directory_registry_operation_outbox SET delivery_state='UNKNOWN', updated_at=? WHERE outbox_id=?",
          claim.claimLeaseUntil + 1,
          claim.outboxId,
        );
        return { blocked: false };
      } catch (error) {
        return { blocked: true, message: String(error?.message ?? error) };
      }
    });
    expect(outcome.blocked).toBe(true);
    expect(outcome.message).toContain("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVED");
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT delivery_state, claim_generation FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      claim.outboxId,
    ).toArray()[0]);
    expect(row).toMatchObject({ delivery_state: "LEASED", claim_generation: 1 });
  });
});


it("retains historical reservation proof after the original claim lease expires", async () => {
  const tenantId = "tenant-registry-reservation-expired-claim-history";
  const { stub, privateJwk } = await prepareDirectory(tenantId);
  const claim = await prepareClaim(stub, tenantId, 1000);
  const assertion = await makeReservationAssertion(privateJwk, claim);
  await reserve(stub, assertion, claim);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const historical = await stub.getHistoricalRegistryAdmissionReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(historical).toMatchObject({
    found: true,
    valid: true,
    admissionId: "admission-reservation-001",
    tenantId,
    claimLeaseUntil: claim.claimLeaseUntil,
    reservationAssertionJti: "reservation-jti-001",
    reservationAssertion: assertion,
  });
});

it("rejects historical reservation proof when the original acceptance event actor is tampered", async () => {
  const tenantId = "tenant-registry-historical-acceptance-actor-tamper";
  const { stub, privateJwk } = await prepareDirectory(tenantId);
  const claim = await prepareClaim(stub, tenantId);
  const assertion = await makeReservationAssertion(privateJwk, claim);
  await reserve(stub, assertion, claim);
  const acceptanceId = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
    "SELECT acceptance_id FROM tenant_directory_registry_operations WHERE operation_id=?",
    claim.operationId,
  ).toArray()[0].acceptance_id);
  await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const triggers = sql.exec(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name",
      "tenant_directory_registry_operation_events",
    ).toArray();
    expect(triggers.length).toBeGreaterThan(0);
    for (const trigger of triggers) {
      const name = trigger.name.replaceAll('"', '""');
      sql.exec('DROP TRIGGER "' + name + '"');
    }
    try {
      sql.exec(
        "UPDATE tenant_directory_registry_operation_events SET actor_id='attacker' WHERE event_id=?",
        acceptanceId,
      );
    } finally {
      for (const trigger of triggers) sql.exec(trigger.sql);
    }
  });
  const historical = await stub.getHistoricalRegistryAdmissionReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(historical).toMatchObject({
    found: true,
    valid: false,
    reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
  });
});

it("allows historical verification with a retained verify-only key after the signed reservation", async () => {
  const tenantId = "tenant-registry-reservation-verify-only-history";
  const { stub, privateJwk } = await prepareDirectory(tenantId);
  const claim = await prepareClaim(stub, tenantId);
  const assertion = await makeReservationAssertion(privateJwk, claim);
  await reserve(stub, assertion, claim);
  const reservedAt = await runInDurableObject(stub, instance => Number(instance.ctx.storage.sql.exec(
    "SELECT reserved_at FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
    "admission-reservation-001",
  ).toArray()[0].reserved_at));
  const verifyOnlyUntil = reservedAt + 500;
  await new Promise(resolve => setTimeout(resolve, 600));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
      [keyId]: { status: "verify_only", verifyOnlyUntil },
    });
  });
  const historical = await stub.getHistoricalRegistryAdmissionReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(historical).toMatchObject({ found: true, valid: true, reservedAt });
});


it("exposes historical reservations through the tenant-bound Ledger adapter", async () => {
  const tenantId = "tenant-registry-reservation-adapter-history";
  const { stub, privateJwk } = await prepareDirectory(tenantId);
  const claim = await prepareClaim(stub, tenantId);
  const assertion = await makeReservationAssertion(privateJwk, claim);
  await reserve(stub, assertion, claim);
  const adapter = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
  const historical = await adapter.registryAdmissionStore.getHistoricalReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(historical).toMatchObject({
    found: true,
    valid: true,
    registryLinkageDigest: await registryLinkageDigestForClaim(claim),
  });
  await expect(adapter.registryAdmissionStore.getHistoricalReservation({
    admissionId: "admission-reservation-001",
    tenantId: "another-tenant",
  })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
});

it("atomically ACKs a signed Ledger terminal receipt, preserves historical proof, and releases the Directory scope lock", async () => {
  const tenantId = "tenant-registry-terminal-ack";
  const { stub, privateJwk } = await prepareDirectory(tenantId);
  const claim = await prepareClaim(stub, tenantId);
  const reservationAssertion = await makeReservationAssertion(privateJwk, claim);
  const reserved = await reserve(stub, reservationAssertion, claim);
  expect(reserved.reserved).toBe(true);

  const historical = await stub.getHistoricalRegistryAdmissionReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(historical).toMatchObject({ found: true, valid: true });
  const registryAdmissionProof = {
    admissionId: historical.admissionId,
    linkageVersion: 1,
    attemptNumber: historical.attemptNumber,
    claimAssertionJti: historical.claimAssertionJti,
    claimGeneration: historical.claimGeneration,
    claimLeaseUntil: historical.claimLeaseUntil,
    claimPrincipal: historical.claimPrincipal,
    claimRequestId: historical.claimRequestId,
    environment: historical.environment,
    operationId: historical.operationId,
    outboxId: historical.outboxId,
    projectId: historical.projectId,
    registryAcceptanceReceiptDigest: historical.registryAcceptanceReceiptDigest,
    registryLinkageDigest: historical.registryLinkageDigest,
    registryOperationDigest: historical.registryOperationDigest,
    reservationAssertion: historical.reservationAssertion,
    reservationAssertionDigest: historical.reservationDigest,
    reservationAssertionJti: historical.reservationAssertionJti,
    reservationKeyId: historical.reservationKeyId,
    reservedAt: historical.reservedAt,
    taskId: historical.taskId,
    tenantId: historical.tenantId,
  };
  const fixture = await makeSignedRegistryTerminalReceiptFixture({
    tenant_id: tenantId,
    environment: "staging",
    operation_id: claim.operationId,
    operation_type: "execution_start",
    scheduler_namespace: "scheduler-reservation",
    scheduled_window: "window-reservation",
    project_id: claim.projectId,
    task_id: claim.taskId,
    attempt_number: claim.attemptNumber,
    request_digest: claim.requestDigest,
  }, {
    admissionId: "admission-reservation-001",
    registryAdmissionProof,
  });
  await runInDurableObject(stub, instance => {
    instance.env.ORCHESTRATOR_LEDGER_REGISTRY_TERMINAL_PUBLIC_KEYS =
      JSON.stringify(fixture.verification.ledgerTerminalPublicKeys);
    instance.env.ORCHESTRATOR_LEDGER_REGISTRY_TERMINAL_KEY_STATUS =
      JSON.stringify(fixture.verification.ledgerTerminalKeyStatus);
  });

  const acknowledged = await stub.acknowledgeRegistryOperation({ receipt: fixture.receipt });
  expect(acknowledged).toMatchObject({
    acknowledged: true,
    replay: false,
    eventRevision: 2,
    sourceLedgerReceiptDigest: fixture.receipt.taskReceiptDigest,
    registryTerminalReceiptDigest: fixture.receipt.receiptDigest,
  });
  const terminal = stub.getRegistryOperationReceipt({
    operationId: claim.operationId,
    tenantId,
    environment: "staging",
    requestDigest: claim.requestDigest,
  });
  expect(terminal).toMatchObject({
    found: true,
    valid: true,
    terminal: true,
    operationState: "COMPLETED",
    outboxState: "ACKNOWLEDGED",
    eventRevision: 2,
    sourceLedgerReceiptDigest: fixture.receipt.taskReceiptDigest,
    registryTerminalReceiptDigest: fixture.receipt.receiptDigest,
  });
  const historicalAfterAck = await stub.getHistoricalRegistryAdmissionReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(historicalAfterAck).toMatchObject({ found: true, valid: true });

  const replay = await stub.acknowledgeRegistryOperation({ receipt: fixture.receipt });
  expect(replay).toMatchObject({
    acknowledged: true,
    replay: true,
    eventId: acknowledged.eventId,
  });
  const persisted = await runInDurableObject(stub, instance => ({
    ackCount: Number(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_terminal_ack_receipts WHERE outbox_id=?",
      claim.outboxId,
    ).one().count),
    outboxState: instance.ctx.storage.sql.exec(
      "SELECT delivery_state FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      claim.outboxId,
    ).one().delivery_state,
    scopeLockCount: Number(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_locks WHERE operation_id=?",
      claim.operationId,
    ).one().count),
  }));
  expect(persisted).toEqual({
    ackCount: 1,
    outboxState: "ACKNOWLEDGED",
    scopeLockCount: 0,
  });
});
