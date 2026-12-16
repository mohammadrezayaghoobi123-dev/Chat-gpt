import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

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
  const directoryKeys = {
    kty: "OKP", crv: "Ed25519", x: exportedPublicJwk.x, ext: true, key_ops: ["verify"],
  };
  const privateJwk = {
    kty: "OKP", crv: "Ed25519", x: exportedPrivateJwk.x, d: exportedPrivateJwk.d,
    ext: true, key_ops: ["sign"],
  };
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
    claimRequestId: claim.claimRequestId,
    claimPrincipal: claim.claimPrincipal,
    claimGeneration: claim.claimGeneration,
    claimAssertionJti: claim.claimAssertionJti,
    claimLeaseUntil: claim.claimLeaseUntil,
    linkageVersion: 1,
  };
  const registryLinkageDigest = await sha256Canonical(linkage);
  claim.registryLinkageDigest = registryLinkageDigest;
  const { linkageVersion: _linkageVersion, ...assertionLinkage } = linkage;
  const claims = {
    v: 1, iss: "platform-admission-directory-signer", aud: "tenant-directory",
    sub: "service:platform-admission-directory-signer", operation: "reserveRegistryAdmission",
    ...assertionLinkage, registryLinkageDigest, jti: "reservation-jti-001", iat: now, exp: now + 20, ...overrides,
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

async function expectInvalidHistoricalReservationProof(stub, tenantId) {
  const proof = await stub.getRegistryAdmissionReservation({
    admissionId: "admission-reservation-001",
    tenantId,
  });
  expect(proof).toMatchObject({
    found: true,
    valid: false,
    reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID",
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
      registryLinkageDigest: claim.registryLinkageDigest,
      claimRequestId: claim.claimRequestId,
      claimAssertionJti: claim.claimAssertionJti,
      claimLeaseUntil: claim.claimLeaseUntil,
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: keyId,
    });
    const context = await stub.getRegistryAdmissionReservationContext({
      tenantId: claim.tenantId,
      environment: "staging",
      operationId: claim.operationId,
      outboxId: claim.outboxId,
      attemptNumber: claim.attemptNumber,
      requestDigest: claim.requestDigest,
    });
    expect({
      found: context.found,
      valid: context.valid,
      claimRequestId: context.claimRequestId,
      claimPrincipal: context.claimPrincipal,
      claimGeneration: context.claimGeneration,
      claimAssertionJti: context.claimAssertionJti,
      reservation: {
        found: context.reservation.found,
        admissionId: context.reservation.admissionId,
        registryLinkageDigest: context.reservation.registryLinkageDigest,
        claimRequestId: context.reservation.claimRequestId,
        claimGeneration: context.reservation.claimGeneration,
        claimAssertionJti: context.reservation.claimAssertionJti,
        reservationAssertionJti: context.reservation.reservationAssertionJti,
        reservationKeyId: context.reservation.reservationKeyId,
      },
    }).toMatchObject({
      found: true,
      valid: true,
      claimRequestId: claim.claimRequestId,
      claimPrincipal: "orchestrator-ledger",
      claimGeneration: claim.claimGeneration,
      claimAssertionJti: claim.claimAssertionJti,
      reservation: {
        found: true,
        admissionId: "admission-reservation-001",
        registryLinkageDigest: claim.registryLinkageDigest,
        claimRequestId: claim.claimRequestId,
        claimGeneration: claim.claimGeneration,
        claimAssertionJti: claim.claimAssertionJti,
        reservationAssertionJti: "reservation-jti-001",
        reservationKeyId: keyId,
      },
    });
    const state = await runInDurableObject(stub, instance => ({
      count: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one().count),
      snapshot: instance.ctx.storage.sql.exec(
        "SELECT reservation_key_snapshot,reservation_key_snapshot_digest FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).toArray()[0],
      ping: instance.ping(),
    }));
    expect(state.count).toBe(1);
    expect(state.ping).toMatchObject({ ok: true, schemaVersion: 19 });
    const snapshot = JSON.parse(state.snapshot.reservation_key_snapshot);
    expect(snapshot).toMatchObject({
      v: 1, tenantId, admissionId: "admission-reservation-001",
      keyId, statusAtReservation: "active",
    });
    expect(snapshot.publicJwk).not.toHaveProperty("d");
    expect(state.snapshot.reservation_key_snapshot_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await sha256Canonical(snapshot)).toBe(state.snapshot.reservation_key_snapshot_digest);
  });

  it("blocks direct SQL insertion of private JWK material at the v19 database boundary", async () => {
    const tenantId = "tenant-registry-admission-snapshot-private-insert";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);

    const attempted = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      const source = sql.exec(
        "SELECT * FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one();
      const snapshot = JSON.parse(source.reservation_key_snapshot);
      snapshot.admissionId = "admission-private-jwk-bypass";
      snapshot.publicJwk.d = "AA";
      const injectedSnapshot = canonicalJson(snapshot);
      try {
        sql.exec(
          "INSERT INTO tenant_directory_registry_admission_reservations(" +
          "admission_id, tenant_id, project_id, task_id, environment, operation_id, outbox_id, attempt_number, " +
          "registry_operation_digest, registry_acceptance_receipt_digest, registry_linkage_digest, " +
          "claim_request_id, claim_principal, claim_generation, claim_assertion_jti, claim_lease_until, " +
          "reservation_assertion_jti, reservation_key_id, reservation_assertion, reserved_at, " +
          "reservation_key_snapshot, reservation_key_snapshot_digest) " +
          "SELECT ?, tenant_id, project_id, task_id, environment, operation_id, outbox_id, attempt_number, " +
          "registry_operation_digest, registry_acceptance_receipt_digest, registry_linkage_digest, " +
          "claim_request_id, claim_principal, claim_generation, claim_assertion_jti, claim_lease_until, " +
          "reservation_assertion_jti || '-private', reservation_key_id, reservation_assertion, reserved_at, ?, ? " +
          "FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
          "admission-private-jwk-bypass", injectedSnapshot, "b".repeat(64), "admission-reservation-001",
        );
        return { blocked: false, message: null };
      } catch (error) {
        return { blocked: true, message: String(error?.message ?? error) };
      }
    });
    expect(attempted.blocked).toBe(true);
    expect(attempted.message).toContain("TENANT_DIRECTORY_REGISTRY_RESERVATION_PUBLIC_JWK_INVALID");
    const proof = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({ found: true, valid: true });
  });

  it("blocks direct SQL insertion of an empty JWK kid at the v19 database boundary", async () => {
    const tenantId = "tenant-registry-admission-snapshot-empty-kid-insert";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);

    const attempted = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      const source = sql.exec(
        "SELECT * FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one();
      const snapshot = JSON.parse(source.reservation_key_snapshot);
      snapshot.admissionId = "admission-empty-kid-bypass";
      snapshot.publicJwk.kid = "";
      const injectedSnapshot = canonicalJson(snapshot);
      try {
        sql.exec(
          "INSERT INTO tenant_directory_registry_admission_reservations(" +
          "admission_id, tenant_id, project_id, task_id, environment, operation_id, outbox_id, attempt_number, " +
          "registry_operation_digest, registry_acceptance_receipt_digest, registry_linkage_digest, " +
          "claim_request_id, claim_principal, claim_generation, claim_assertion_jti, claim_lease_until, " +
          "reservation_assertion_jti, reservation_key_id, reservation_assertion, reserved_at, " +
          "reservation_key_snapshot, reservation_key_snapshot_digest) " +
          "SELECT ?, tenant_id, project_id, task_id, environment, operation_id, outbox_id, attempt_number, " +
          "registry_operation_digest, registry_acceptance_receipt_digest, registry_linkage_digest, " +
          "claim_request_id, claim_principal, claim_generation, claim_assertion_jti, claim_lease_until, " +
          "reservation_assertion_jti || '-empty-kid', reservation_key_id, reservation_assertion, reserved_at, ?, ? " +
          "FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
          "admission-empty-kid-bypass", injectedSnapshot, "c".repeat(64), "admission-reservation-001",
        );
        return { blocked: false, message: null };
      } catch (error) {
        return { blocked: true, message: String(error?.message ?? error) };
      }
    });
    expect(attempted.blocked).toBe(true);
    expect(attempted.message).toContain("TENANT_DIRECTORY_REGISTRY_RESERVATION_PUBLIC_JWK_INVALID");
    const proof = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({ found: true, valid: true });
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
    expect(row.registry_linkage_digest).toBe(claim.registryLinkageDigest);
  });

  it("holds a reserved Outbox in LEASED and requires reconciliation after lease expiry", async () => {
    const tenantId = "tenant-registry-admission-fence";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId, 1000);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await new Promise(resolve => setTimeout(resolve, 1100));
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

  it("verifies immutable reservation proof after the original claim lease expires", async () => {
    const tenantId = "tenant-registry-admission-historical-proof";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId, 1000);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);

    await new Promise(resolve => setTimeout(resolve, 1100));
    const proof = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: true,
      admissionId: "admission-reservation-001",
      tenantId,
      projectId: claim.projectId,
      taskId: claim.taskId,
      operationId: claim.operationId,
      registryLinkageDigest: claim.registryLinkageDigest,
      reservationAssertionJti: "reservation-jti-001",
    });

    const outbox = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT delivery_state, lease_until FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      claim.outboxId,
    ).toArray()[0]);
    expect(outbox.delivery_state).toBe("LEASED");
    expect(Number(outbox.lease_until)).toBeLessThanOrEqual(Date.now());
  });

  it("rejects private JWK material in the configured reservation verification key", async () => {
    const tenantId = "tenant-registry-admission-private-key-reject";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await runInDurableObject(stub, instance => {
      const configured = JSON.parse(instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS);
      configured[keyId].d = "AA";
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS = JSON.stringify(configured);
    });
    let result = null;
    try {
      result = await reserve(stub, assertion, claim);
    } catch (error) {
      expect(error.code).toBe("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED");
    }
    expect(result).toBeNull();
    const count = await runInDurableObject(stub, instance => Number(
      instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one().count,
    ));
    expect(count).toBe(0);
  });

  it.each([
    {
      description: "malformed",
      tenantId: "tenant-registry-admission-snapshot-malformed-status",
      status: "unknown",
    },
    {
      description: "revoked",
      tenantId: "tenant-registry-admission-snapshot-revoked",
      status: "revoked",
    },
  ])("rejects historical proof with $description current key status", async ({ tenantId, status }) => {
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
        [keyId]: { status },
      });
    });
    await expectInvalidHistoricalReservationProof(stub, tenantId);
  });

  it("continues verifying a new immutable proof after its live key-status entry is removed", async () => {
    const tenantId = "tenant-registry-admission-missing-key-status";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);

    const originalStatus = await runInDurableObject(stub, instance =>
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS);
    try {
      await runInDurableObject(stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({});
      });
      const proof = await stub.getRegistryAdmissionReservation({
        admissionId: "admission-reservation-001",
        tenantId,
      });
      expect(proof).toMatchObject({
        found: true,
        valid: true,
        admissionId: "admission-reservation-001",
        reservationKeyId: keyId,
      });
    } finally {
      await runInDurableObject(stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = originalStatus;
      });
    }
  });

  it("rejects a reservation-time snapshot when the stored digest is tampered", async () => {
    const tenantId = "tenant-registry-admission-snapshot-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    const tamper = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      const noUpdateGuardSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
        "tenant_directory_registry_admission_reservations_no_update",
      ).one().sql;
      sql.exec("DROP TRIGGER tenant_directory_registry_admission_reservations_no_update");
      sql.exec(
        "UPDATE tenant_directory_registry_admission_reservations SET reservation_key_snapshot_digest=? WHERE admission_id=?",
        "f".repeat(64), "admission-reservation-001",
      );
      sql.exec(noUpdateGuardSql);
      return sql.exec(
        "SELECT reservation_key_snapshot_digest FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).toArray()[0].reservation_key_snapshot_digest;
    });
    expect(tamper).toBe("f".repeat(64));
    await expectInvalidHistoricalReservationProof(stub, tenantId);
  });

  it("rejects private JWK material injected into a stored historical snapshot", async () => {
    const tenantId = "tenant-registry-admission-snapshot-private-read";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);

    const originalSnapshotJson = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT reservation_key_snapshot FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
      "admission-reservation-001",
    ).one().reservation_key_snapshot);
    const snapshot = JSON.parse(originalSnapshotJson);
    snapshot.publicJwk.d = "AA";
    const tamperedSnapshotJson = canonicalJson(snapshot);
    const tamperedDigest = await sha256Canonical(snapshot);
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      const noUpdateGuardSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
        "tenant_directory_registry_admission_reservations_no_update",
      ).one().sql;
      sql.exec("DROP TRIGGER tenant_directory_registry_admission_reservations_no_update");
      try {
        sql.exec(
          "UPDATE tenant_directory_registry_admission_reservations SET reservation_key_snapshot=?, reservation_key_snapshot_digest=? WHERE admission_id=?",
          tamperedSnapshotJson, tamperedDigest, "admission-reservation-001",
        );
      } finally {
        sql.exec(noUpdateGuardSql);
      }
    });

    expect(tamperedDigest).toMatch(/^[a-f0-9]{64}$/);
    const proof = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID",
    });
  });

  it("marks the directory unhealthy when the v19 snapshot insert guard is weakened", async () => {
    const tenantId = "tenant-registry-admission-snapshot-guard-tamper";
    const { stub } = await prepareDirectory(tenantId);
    const before = await runInDurableObject(stub, instance => instance.ping());
    expect(before).toMatchObject({ ok: true, schemaVersion: 19 });

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER tenant_directory_registry_admission_reservations_snapshot_insert_guard");
      sql.exec(
        "CREATE TRIGGER tenant_directory_registry_admission_reservations_snapshot_insert_guard " +
        "BEFORE INSERT ON tenant_directory_registry_admission_reservations " +
        "BEGIN SELECT 1; END"
      );
    });

    const after = await runInDurableObject(stub, instance => instance.ping());
    expect(after.ok).toBe(false);
  });

  it("fails closed for missing, cross-namespace, and tampered historical reservation proofs", async () => {
    const tenantId = "tenant-registry-admission-proof-negative-cases";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const missing = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-does-not-exist",
      tenantId,
    });
    expect(missing).toMatchObject({
      found: false,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_NOT_FOUND",
    });
    let crossNamespaceError = null;
    try {
      await stub.getRegistryAdmissionReservation({
        admissionId: "admission-does-not-exist",
        tenantId: "tenant-registry-admission-other-namespace",
      });
    } catch (error) {
      crossNamespaceError = error;
    }
    expect(crossNamespaceError).toMatchObject({ code: "TENANT_DIRECTORY_NAMESPACE_MISMATCH" });

    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    const tamper = await runInDurableObject(stub, instance => {
      try {
        instance.ctx.storage.sql.exec(
          "UPDATE tenant_directory_registry_admission_reservations SET registry_linkage_digest=? WHERE admission_id=?",
          "f".repeat(64),
          "admission-reservation-001",
        );
        return { blocked: false };
      } catch (error) {
        return { blocked: true, message: String(error?.message ?? error) };
      }
    });
    expect(tamper.blocked).toBe(true);
    expect(tamper.message).toContain("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_APPEND_ONLY");
    const proof = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({ found: true, valid: true });
  });

  it("accepts historical proof under a retained verify-only key but rejects new reservations with that key", async () => {
    const tenantId = "tenant-registry-admission-verify-only-history";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const originalStatus = await runInDurableObject(stub, instance =>
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS);
    try {
      const claim = await prepareClaim(stub, tenantId);
      const assertion = await makeReservationAssertion(privateJwk, claim);
      const reserved = await reserve(stub, assertion, claim);
      const verifyOnlyUntil = Number(reserved.reservedAt) + 60_000;

      await runInDurableObject(stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
          [keyId]: { status: "verify_only", verifyOnlyUntil },
        });
      });

      const proof = await stub.getRegistryAdmissionReservation({
        admissionId: "admission-reservation-001",
        tenantId,
      });
      expect(proof).toMatchObject({ found: true, valid: true, reservationKeyId: keyId });

      const secondTenantId = "tenant-registry-admission-verify-only-writer";
      const second = await prepareDirectory(secondTenantId);
      const secondClaim = await prepareClaim(second.stub, secondTenantId);
      const secondAssertion = await makeReservationAssertion(second.privateJwk, secondClaim);
      await runInDurableObject(second.stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
          [keyId]: { status: "verify_only", verifyOnlyUntil: Date.now() + 60_000 },
        });
      });
      await expect(reserve(second.stub, secondAssertion, secondClaim)).rejects.toMatchObject({
        code: "TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED",
      });
    } finally {
      await runInDurableObject(stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = originalStatus;
      });
    }
  });

  it("rejects snapshot-backed historical proof when verify-only expired before reservation", async () => {
    const tenantId = "tenant-registry-admission-expired-verify-only-history";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const originalStatus = await runInDurableObject(stub, instance =>
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS);
    try {
      const claim = await prepareClaim(stub, tenantId);
      const assertion = await makeReservationAssertion(privateJwk, claim);
      const reserved = await reserve(stub, assertion, claim);
      const verifyOnlyUntil = Math.max(1, Number(reserved.reservedAt) - 1);

      await runInDurableObject(stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
          [keyId]: { status: "verify_only", verifyOnlyUntil },
        });
      });

      const proof = await stub.getRegistryAdmissionReservation({
        admissionId: "admission-reservation-001",
        tenantId,
      });
      expect(proof).toMatchObject({
        found: true,
        valid: false,
        reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID",
      });
    } finally {
      await runInDurableObject(stub, instance => {
        instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = originalStatus;
      });
    }
  });

});
