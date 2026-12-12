import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

const keyId = "registryA";
const workerKeyId = "workerA";
const workerKeys = JSON.stringify({ [workerKeyId]: "a".repeat(64) });

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function sha256RawHex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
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


async function transitionReservedOutboxForHistoricalRead(stub, claim, transition) {
  if (!["ACKNOWLEDGED", "reclaimed"].includes(transition)) {
    throw new Error("Unsupported test lifecycle transition.");
  }
  await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const triggerNames = [
      "tenant_directory_registry_admission_reservations_outbox_fence",
      ...(transition === "reclaimed" ? ["tenant_directory_registry_operation_outbox_update_guard"] : []),
    ];
    const triggerDefinitions = sql.exec(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name IN (" +
      triggerNames.map(() => "?").join(",") + ")",
      ...triggerNames,
    ).toArray();
    if (triggerDefinitions.length !== triggerNames.length ||
        triggerDefinitions.some(trigger => !triggerNames.includes(trigger.name) || typeof trigger.sql !== "string")) {
      throw new Error("The exact Registry Outbox lifecycle guards were not found.");
    }
    try {
      for (const triggerName of triggerNames) {
        sql.exec("DROP TRIGGER " + triggerName);
      }
      if (transition === "ACKNOWLEDGED") {
        sql.exec(
          "UPDATE tenant_directory_registry_operation_outbox " +
          "SET delivery_state='ACKNOWLEDGED', updated_at=? WHERE outbox_id=?",
          Date.now(), claim.outboxId,
        );
      } else {
        // Test-only future-lifecycle fixture: schema v17 currently prevents
        // reclaim after reservation. Remove the exact update guard only while
        // constructing a generation-2 row and its append-only Reclaim event.
        const updatedAt = claim.claimLeaseUntil + 1;
        const leaseUntil = updatedAt + 120000;
        const claimRequestId = "claim-reservation-reclaimed-002";
        const claimAssertionJti = "claim-jti-reservation-reclaimed-002";
        sql.exec(
          "UPDATE tenant_directory_registry_operation_outbox SET " +
          "delivery_state='LEASED', claim_request_id=?, claim_assertion_jti=?, " +
          "claim_generation=claim_generation+1, attempt_count=attempt_count+1, " +
          "lease_until=?, updated_at=? WHERE outbox_id=?",
          claimRequestId, claimAssertionJti, leaseUntil, updatedAt, claim.outboxId,
        );
        sql.exec(
          "INSERT INTO tenant_directory_registry_operation_claim_events(" +
          "claim_event_id, outbox_id, operation_id, attempt_number, tenant_id, environment, request_digest, " +
          "claim_request_id, claim_principal, claim_assertion_jti, claim_generation, lease_until, " +
          "event_type, created_at, provenance_status" +
          ") VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'orchestrator-ledger', ?, 2, ?, 'registry.outbox.reclaimed', ?, 'VERIFIED_V16')",
          "td-registry-claim-event-reclaimed-002",
          claim.outboxId,
          claim.operationId,
          claim.attemptNumber,
          claim.tenantId,
          "staging",
          claim.requestDigest,
          claimRequestId,
          claimAssertionJti,
          leaseUntil,
          updatedAt,
        );
      }
    } finally {
      // Restore the exact schema-owned SQL definitions captured above, even
      // when a partial drop or the simulated lifecycle update fails.
      for (const trigger of triggerDefinitions) {
        sql.exec("DROP TRIGGER IF EXISTS " + trigger.name);
        sql.exec(trigger.sql);
      }
    }
    expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 17 });
  });
}

async function mutateAppendOnlyRowForTest(stub, tableName, updateSql, ...params) {
  await runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const triggers = sql.exec(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name",
      tableName,
    ).toArray();
    if (triggers.length === 0 || triggers.some(trigger =>
      typeof trigger.sql !== "string" || !trigger.sql.startsWith("CREATE TRIGGER"))) {
      throw new Error("Expected append-only table triggers were not available for the isolated corruption fixture.");
    }
    try {
      for (const trigger of triggers) {
        const name = trigger.name.replaceAll('"', '""');
        sql.exec('DROP TRIGGER "' + name + '"');
      }
      sql.exec(updateSql, ...params);
    } finally {
      for (const trigger of triggers) sql.exec(trigger.sql);
    }
    const restored = sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND tbl_name=?",
      tableName,
    ).one();
    if (Number(restored.count) !== triggers.length) {
      throw new Error("Append-only table trigger inventory was not fully restored.");
    }
  });
}


describe("TenantDirectory Registry admission reservation", () => {
  it("pins the exact claim tuple and makes identical reservation replay idempotent", async () => {
    const tenantId = "tenant-registry-admission-reservation";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const registryLinkageDigest = await registryLinkageDigestForClaim(claim);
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
      registryLinkageDigest,
    });

    const verifiedReservation = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(verifiedReservation).toMatchObject({
      found: true,
      valid: true,
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: keyId,
      reservationDigest: await sha256RawHex(assertion),
    });
    expect(verifiedReservation).not.toHaveProperty("reservationAssertion");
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
    const originalDigest = await registryLinkageDigestForClaim(claim);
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
    expect(row.registry_linkage_digest).toBe(originalDigest);
  });


  it("rejects creating a new Reservation after its signing key becomes verify-only", async () => {
    const tenantId = "tenant-registry-reservation-writer-verify-only";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);

    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
        [keyId]: { status: "verify_only", verifyOnlyUntil: Date.now() + 60_000 },
      });
    });

    await expect(reserve(stub, assertion, claim)).rejects.toMatchObject({
      code: "TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_ASSERTION_REJECTED",
    });
    const count = await runInDurableObject(stub, instance => Number(
      instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one().count,
    ));
    expect(count).toBe(0);
  });

  it.each(["ACKNOWLEDGED", "reclaimed"])(
    "verifies the immutable historical reservation after Outbox transition %s",
    async transition => {
      const tenantId = "tenant-registry-reservation-history-" + transition.toLowerCase();
      const { stub, privateJwk } = await prepareDirectory(tenantId);
      const claim = await prepareClaim(stub, tenantId);
      const assertion = await makeReservationAssertion(privateJwk, claim);
      await reserve(stub, assertion, claim);
      const registryLinkageDigest = await registryLinkageDigestForClaim(claim);

      await transitionReservedOutboxForHistoricalRead(stub, claim, transition);

      const directory = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
      const historical = await directory.registryAdmissionStore.getHistoricalReservation({
        admissionId: "admission-reservation-001",
        tenantId,
      });
      expect(historical).toMatchObject({
        found: true,
        valid: true,
        admissionId: "admission-reservation-001",
        tenantId,
        operationId: claim.operationId,
        outboxId: claim.outboxId,
        claimGeneration: claim.claimGeneration,
        claimAssertionJti: claim.claimAssertionJti,
        claimLeaseUntil: claim.claimLeaseUntil,
        registryLinkageDigest,
        reservationAssertionJti: "reservation-jti-001",
        reservationKeyId: keyId,
        reservationDigest: await sha256RawHex(assertion),
      });
      expect(historical).not.toHaveProperty("reservationAssertion");

      const current = await stub.getRegistryAdmissionReservation({
        admissionId: "admission-reservation-001",
        tenantId,
      });
      expect(current).toMatchObject({ found: true, valid: false });
    },
  );

  it("retains historical proof after its signer key becomes verify-only while keeping live reads active-only", async () => {
    const tenantId = "tenant-registry-reservation-verify-only-history";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    const reservedAt = await runInDurableObject(stub, instance => Number(
      instance.ctx.storage.sql.exec(
        "SELECT reserved_at FROM tenant_directory_registry_admission_reservations WHERE admission_id=?",
        "admission-reservation-001",
      ).one().reserved_at,
    ));
    const verifyOnlyUntil = reservedAt + 250;
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
        [keyId]: { status: "verify_only", verifyOnlyUntil },
      });
    });

    await new Promise(resolve => setTimeout(resolve, 300));

    const historical = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(historical).toMatchObject({
      found: true,
      valid: true,
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: keyId,
      reservedAt,
    });

    const live = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(live).toMatchObject({ found: true, valid: false });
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
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_registry_operation_events",
      "UPDATE tenant_directory_registry_operation_events SET actor_id='attacker' WHERE event_id=?",
      acceptanceId,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });


  it("rejects historical reservation proof when the original audit event has a non-null before version", async () => {
    const tenantId = "tenant-registry-historical-audit-before-version-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    const auditEventId = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT audit_event_id FROM tenant_directory_registry_operations WHERE operation_id=?",
      claim.operationId,
    ).toArray()[0].audit_event_id);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_audit_events",
      "UPDATE tenant_directory_audit_events SET before_version=0 WHERE event_id=?",
      auditEventId,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });


  it("rejects historical reservation proof when immutable Outbox identity is tampered", async () => {
    const tenantId = "tenant-registry-historical-outbox-identity-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_registry_operation_outbox",
      "UPDATE tenant_directory_registry_operation_outbox SET environment='production' WHERE outbox_id=?",
      claim.outboxId,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });


  it("rejects historical reservation proof when the original audit event actor is tampered", async () => {
    const tenantId = "tenant-registry-historical-audit-actor-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    const auditEventId = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT audit_event_id FROM tenant_directory_registry_operations WHERE operation_id=?",
      claim.operationId,
    ).toArray()[0].audit_event_id);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_audit_events",
      "UPDATE tenant_directory_audit_events SET actor_id='attacker' WHERE event_id=?",
      auditEventId,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });

  it("rejects historical reservation proof when the original claim event assertion JTI is tampered", async () => {
    const tenantId = "tenant-registry-historical-claim-jti-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_registry_operation_claim_events",
      "UPDATE tenant_directory_registry_operation_claim_events SET claim_assertion_jti='attacker' WHERE outbox_id=? AND claim_generation=?",
      claim.outboxId,
      claim.claimGeneration,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });

  it("rejects a generation-one reservation bound to a reclaimed claim event", async () => {
    const tenantId = "tenant-registry-historical-claim-event-type-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_registry_operation_claim_events",
      "UPDATE tenant_directory_registry_operation_claim_events SET event_type='registry.outbox.reclaimed' WHERE outbox_id=? AND claim_generation=?",
      claim.outboxId,
      claim.claimGeneration,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });

  it("rejects historical reservation proof when the original Attempt permit JTI is tampered", async () => {
    const tenantId = "tenant-registry-historical-attempt-jti-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_registry_operation_attempts",
      "UPDATE tenant_directory_registry_operation_attempts SET permit_jti='attacker' WHERE operation_id=? AND attempt_number=?",
      claim.operationId,
      claim.attemptNumber,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });

  it("rejects historical reservation proof when the original Attempt permit ID is tampered", async () => {
    const tenantId = "tenant-registry-historical-attempt-permit-id-tamper";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await mutateAppendOnlyRowForTest(
      stub,
      "tenant_directory_registry_operation_attempts",
      "UPDATE tenant_directory_registry_operation_attempts SET permit_id='attacker-permit' WHERE operation_id=? AND attempt_number=?",
      claim.operationId,
      claim.attemptNumber,
    );
    const proof = await stub.getHistoricalRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(proof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_RESERVATION_INVALID",
    });
  });

  it("holds a reserved Outbox in LEASED and requires reconciliation after lease expiry", async () => {
    const tenantId = "tenant-registry-admission-fence";
    const { stub, privateJwk } = await prepareDirectory(tenantId);
    const claim = await prepareClaim(stub, tenantId, 1000);
    const registryLinkageDigest = await registryLinkageDigestForClaim(claim);
    const assertion = await makeReservationAssertion(privateJwk, claim);
    await reserve(stub, assertion, claim);
    await new Promise(resolve => setTimeout(resolve, 1100));
    const persistedReservation = await stub.getRegistryAdmissionReservation({
      admissionId: "admission-reservation-001",
      tenantId,
    });
    expect(persistedReservation).toMatchObject({
      found: true,
      valid: true,
      admissionId: "admission-reservation-001",
      tenantId,
      registryLinkageDigest,
    });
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
    const ackOutcome = await runInDurableObject(stub, instance => {
      try {
        instance.ctx.storage.sql.exec(
          "UPDATE tenant_directory_registry_operation_outbox SET delivery_state='ACKNOWLEDGED', updated_at=? WHERE outbox_id=?",
          claim.claimLeaseUntil + 1,
          claim.outboxId,
        );
        return { blocked: false };
      } catch (error) {
        return { blocked: true, message: String(error?.message ?? error) };
      }
    });
    expect(ackOutcome.blocked).toBe(true);
    expect(ackOutcome.message).toContain("TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVED");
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
