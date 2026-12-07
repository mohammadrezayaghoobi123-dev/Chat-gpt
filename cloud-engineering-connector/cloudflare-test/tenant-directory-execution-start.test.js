import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { configureMembershipRevocationTransitionSigner } from "./membership-revocation-test-helper.js";

const KEY_SET = JSON.stringify({ test: "e".repeat(64) });

function adaptersFor(tenantId) {
  return createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
}

async function configureDirectory(tenantId) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = KEY_SET;
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
  });
  await configureMembershipRevocationTransitionSigner(
    tenantId,
    "td-exec-start-key",
  );
}

async function adminAssertion(operation, tenantId, projectId, nowMs, target) {
  return createTenantDirectoryAdminAssertion(KEY_SET, "test", {
    subject: "tenant-directory-provisioner",
    operation,
    tenantId,
    projectId,
    nowMs,
    target,
  });
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now) {
  await configureDirectory(tenantId);
  const adapters = adaptersFor(tenantId);
  const membership = await adapters.provisioningStore.upsertMembership({
    assertion: await adminAssertion(
      "upsertMembership", tenantId, null, now,
      { principalId, membershipId: "membership-" + principalId, role: "tenant-member", status: "active", expectedVersion: 0 },
    ),
    tenantId, principalId, membershipId: "membership-" + principalId,
    role: "tenant-member", status: "active", expectedVersion: 0, now,
  });
  const policy = await adapters.provisioningStore.upsertProjectPolicy({
    assertion: await adminAssertion(
      "upsertProjectPolicy", tenantId, projectId, now + 1,
      { projectId, principalId, action, resourceDigest, effect: "allow", policyVersion: "policy-v1", status: "active", expectedVersion: 0 },
    ),
    tenantId, projectId, principalId, action, resourceDigest,
    effect: "allow", policyVersion: "policy-v1", status: "active", expectedVersion: 0, now: now + 1,
  });
  return { membership, policy };
}

async function makeReservationInput({
  tenantId = "tenant-start-a",
  projectId = "project-start-a",
  principalId = "principal-start-a",
  taskId = "task-start-a",
  executorId = "executor-start-a",
  action = "task.create",
  resourceDigest,
  startReservationId = "start-reservation-a",
  claimOperationId = "claim-operation-" + taskId,
  leaseGeneration = 1,
  now = Date.now(),
  membershipId = "membership-" + principalId,
  membershipVersion = 1,
  policyScopeEpoch = 1,
  policyRuleVersion = 1,
  policyDecisionId = "policy-start-a",
  policyRuleResourceDigest = resourceDigest,
  taskVersion = 1,
  taskState = "SCHEDULED",
} = {}) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  const input = {
    tenantId,
    projectId,
    principalId,
    taskId,
    taskDigest: await sha256("task:" + taskId),
    admissionId: "admission-" + taskId,
    admissionReceiptJti: "admission-jti-" + taskId,
    membershipId,
    membershipVersion,
    policyScopeEpoch,
    policyRuleVersion,
    policyDecisionId,
    policyRuleResourceDigest,
    action,
    resourceDigest,
    taskVersion,
    taskState,
    executorId,
    leaseGeneration,
    startReservationId,
    claimOperationId,
    now,
  };
  const requestDigest = await sha256Canonical({
    tenantId, projectId, principalId, taskId, taskDigest: input.taskDigest,
    admissionId: input.admissionId, admissionReceiptJti: input.admissionReceiptJti,
    membershipId, membershipVersion, policyScopeEpoch, policyRuleVersion,
    policyDecisionId, policyRuleResourceDigest, action, resourceDigest,
    taskVersion, taskState, executorId, leaseGeneration, startReservationId, claimOperationId,
  });
  const assertion = await createAgentWorkerAssertion(KEY_SET, "test", {
    subject: "orchestrator-ledger",
    operation: "reserveExecutionStart",
    tenantId,
    projectId,
    taskId,
    requestDigest,
    nowMs: now,
  });
  return { stub, input: { ...input, assertion } };
}

describe("TenantDirectory execution-start reservation authority", () => {
  it("reserves against current membership and exact policy scope, then replays one immutable reservation", async () => {
    const tenantId = "tenant-start-a";
    const projectId = "project-start-a";
    const principalId = "principal-start-a";
    const taskId = "task-start-a";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-a");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    await configureDirectory(tenantId);
    const directory = adaptersFor(tenantId);
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });

    const first = await directory.executionStartStore.reserveExecutionStart(reservation.input);
    expect(first).toMatchObject({
      reserved: true,
      replay: false,
      startReservationId: reservation.input.startReservationId,
      claimOperationId: reservation.input.claimOperationId,
      tenantId, projectId, principalId, taskId,
      leaseGeneration: 1,
      policyScopeEpoch: policy.policyScopeEpoch,
    });
    expect(typeof first.startPermit, "a durable reservation must return a signed one-time Start Permit").toBe("string");
    expect(first.startPermit).toMatch(/^esp1\.[A-Za-z0-9._-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(first).toMatchObject({
      permitIssued: true,
      startPermitKey: { algorithm: "Ed25519", status: "active", keyId: expect.any(String), publicKey: expect.any(String) },
      startPermitJti: expect.stringMatching(/^esp-/),
    });
    const permitParts = first.startPermit.split(".");
    const permitClaimsText = new TextDecoder().decode(decodeBase64Url(permitParts[2]));
    const permitClaims = JSON.parse(permitClaimsText);
    expect(permitClaims).toMatchObject({
      iss: "tenant-directory",
      aud: "orchestrator-ledger",
      tenantId,
      projectId,
      sub: principalId,
      taskId,
      admissionReceiptJti: reservation.input.admissionReceiptJti,
      claimOperationId: reservation.input.claimOperationId,
      startReservationId: first.startReservationId,
      leaseGeneration: first.leaseGeneration,
      executorId: reservation.input.executorId,
    });
    expect(permitClaims.jti).toBe(first.startPermitJti);
    expect(permitClaims.exp - permitClaims.iat).toBe(30);
    const verificationKeyBytes = Uint8Array.from(
      atob(first.startPermitKey.publicKey),
      character => character.charCodeAt(0),
    );
    const verificationKey = await crypto.subtle.importKey(
      "raw", verificationKeyBytes, { name: "Ed25519" }, false, ["verify"],
    );
    const permitSignature = decodeBase64Url(permitParts[3]);
    const verified = await crypto.subtle.verify(
      { name: "Ed25519" },
      verificationKey,
      permitSignature,
      new TextEncoder().encode(permitParts.slice(0, 3).join(".")),
    );
    expect(verified).toBe(true);
    verificationKeyBytes.fill(0);
    permitSignature.fill(0);

    const replay = await directory.executionStartStore.reserveExecutionStart(reservation.input);
    expect(replay).toMatchObject({
      reserved: true,
      replay: true,
      startReservationId: reservation.input.startReservationId,
      requestDigest: first.requestDigest,
    });
    expect(replay.permitIssued).toBe(true);
    expect(replay.startPermitKey.keyId).toBe(first.startPermitKey.keyId);
    expect(replay.startPermit).not.toBe(first.startPermit);
    expect(replay.startPermitJti).not.toBe(first.startPermitJti);

    await runInDurableObject(reservation.stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_start_reservations WHERE start_reservation_id = ?",
        reservation.input.startReservationId,
      ).one().count).toBe(1);
      expect(() => sql.exec(
        "UPDATE tenant_directory_execution_start_reservations SET executor_id = 'attacker' WHERE start_reservation_id = ?",
        reservation.input.startReservationId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_directory_execution_start_reservations WHERE start_reservation_id = ?",
        reservation.input.startReservationId,
      )).toThrow();
    });
  });

  it("retains one immutable reservation across signer outage and retries the same reservation after recovery", async () => {
    const tenantId = "tenant-start-signer-outage";
    const projectId = "project-start-signer-outage";
    const principalId = "principal-start-signer-outage";
    const taskId = "task-start-signer-outage";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-signer-outage");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });

    let originalSigner;
    await runInDurableObject(reservation.stub, instance => {
      originalSigner = instance.env.ADMISSION_SIGNER;
      expect(typeof originalSigner?.fetch).toBe("function");
      instance.env.ADMISSION_SIGNER = {
        fetch: async () => { throw new Error("synthetic signer outage"); },
      };
    });

    const unavailable = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
    expect(unavailable).toMatchObject({
      reserved: true,
      replay: false,
      permitIssued: false,
      startReservationId: reservation.input.startReservationId,
      permitErrorCode: "EXECUTION_START_SIGNER_UNAVAILABLE",
    });
    expect(unavailable.startPermit).toBeNull();

    await runInDurableObject(reservation.stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT start_reservation_id, request_digest FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, taskId,
      ).toArray()).toEqual([{
        start_reservation_id: reservation.input.startReservationId,
        request_digest: unavailable.requestDigest,
      }]);
      expect(sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id = ?",
        tenantId,
      ).toArray()).toEqual([{ status: "provisioning" }]);
    });

    await runInDurableObject(reservation.stub, instance => {
      instance.env.ADMISSION_SIGNER = originalSigner;
    });
    const recovered = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
    expect(recovered).toMatchObject({
      reserved: true,
      replay: true,
      permitIssued: true,
      startReservationId: reservation.input.startReservationId,
      startPermitJti: expect.stringMatching(/^esp-/),
      startPermitKey: { algorithm: "Ed25519", status: "active" },
    });
    expect(recovered.startPermit).toMatch(/^esp1\./);

    await runInDurableObject(reservation.stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, taskId,
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id = ?",
        tenantId,
      ).toArray()).toEqual([{ status: "active" }]);
    });
  });

  it("preserves a committed reservation when revocation happens afterward and replays the same reservation", async () => {
    const tenantId = "tenant-start-reserve-first";
    const projectId = "project-start-reserve-first";
    const principalId = "principal-start-reserve-first";
    const taskId = "task-start-reserve-first";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-reserve-first");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });

    // Deterministically commit the authorization boundary before revocation.
    const first = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
    expect(first).toMatchObject({
      reserved: true,
      replay: false,
      permitIssued: true,
      startReservationId: reservation.input.startReservationId,
      requestDigest: expect.any(String),
      startPermitJti: expect.stringMatching(/^esp-/),
    });
    expect(first.startPermit).toMatch(/^esp1\./);

    const revoked = await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(
        "beginMembershipRevocation", tenantId, null, now + 3,
        { principalId, expectedVersion: 1, transitionId: "transition-start-reserve-first" },
      ),
      tenantId, principalId, expectedVersion: 1,
      transitionId: "transition-start-reserve-first", now: now + 3,
    });
    expect(revoked).toMatchObject({ pending: true, replay: false });

    const replay = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
    expect(replay).toMatchObject({
      reserved: true,
      replay: true,
      permitIssued: true,
      startReservationId: first.startReservationId,
      requestDigest: first.requestDigest,
      startPermitKey: { keyId: first.startPermitKey.keyId, algorithm: "Ed25519", status: "active" },
    });
    expect(replay.startPermit).toMatch(/^esp1\./);
    expect(replay.startPermitJti).not.toBe(first.startPermitJti);

    await runInDurableObject(reservation.stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT status, version FROM tenant_memberships WHERE tenant_id = ? AND principal_id = ?",
        tenantId, principalId,
      ).toArray()).toEqual([{ status: "suspended", version: 2 }]);
      expect(sql.exec(
        "SELECT start_reservation_id, request_digest, lease_generation FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, taskId,
      ).toArray()).toEqual([{
        start_reservation_id: first.startReservationId,
        request_digest: first.requestDigest,
        lease_generation: 1,
      }]);
    });
  });

  it("fails closed after the tenant signing key is revoked instead of auto-provisioning a replacement", async () => {
    const tenantId = "tenant-start-key-revoked";
    const projectId = "project-start-key-revoked";
    const principalId = "principal-start-key-revoked";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-key-revoked");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const firstReservation = await makeReservationInput({
      tenantId,
      projectId,
      principalId,
      taskId: "task-start-key-revoked-first",
      action,
      resourceDigest,
      now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const first = await adapters.executionStartStore.reserveExecutionStart(firstReservation.input);
    expect(first).toMatchObject({
      reserved: true,
      permitIssued: true,
      startPermitKey: { status: "active", algorithm: "Ed25519" },
    });

    await runInDurableObject(firstReservation.stub, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_directory_execution_signing_keys SET status = 'revoked', updated_at = ? WHERE tenant_id = ? AND key_id = ? AND status = 'active'",
        now + 10, tenantId, first.startPermitKey.keyId,
      );
      expect(instance.ctx.storage.sql.exec(
        "SELECT key_id, status FROM tenant_directory_execution_signing_keys WHERE tenant_id = ?",
        tenantId,
      ).toArray()).toEqual([{ key_id: first.startPermitKey.keyId, status: "revoked" }]);
    });

    const secondReservation = await makeReservationInput({
      tenantId,
      projectId,
      principalId,
      taskId: "task-start-key-revoked-second",
      action,
      resourceDigest,
      startReservationId: "start-reservation-key-revoked-second",
      claimOperationId: "claim-operation-key-revoked-second",
      now: now + 11,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const denied = await adapters.executionStartStore.reserveExecutionStart(secondReservation.input);
    expect(denied).toMatchObject({
      reserved: true,
      permitIssued: false,
      startReservationId: secondReservation.input.startReservationId,
      permitErrorCode: "EXECUTION_START_SIGNER_UNAVAILABLE",
    });
    expect(denied.startPermit).toBeNull();

    await runInDurableObject(secondReservation.stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT key_id, status FROM tenant_directory_execution_signing_keys WHERE tenant_id = ?",
        tenantId,
      ).toArray()).toEqual([{ key_id: first.startPermitKey.keyId, status: "revoked" }]);
      expect(sql.exec(
        "SELECT start_reservation_id FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ?",
        tenantId, projectId,
      ).toArray()).toEqual([
        { start_reservation_id: firstReservation.input.startReservationId },
        { start_reservation_id: secondReservation.input.startReservationId },
      ]);
    });
  });

  it("does not return a permit when its signing key is revoked during the signer RPC", async () => {
    const tenantId = "tenant-start-key-revoked-in-flight";
    const projectId = "project-start-key-revoked-in-flight";
    const principalId = "principal-start-key-revoked-in-flight";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-key-revoked-in-flight");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const firstReservation = await makeReservationInput({
      tenantId,
      projectId,
      principalId,
      taskId: "task-start-key-revoked-in-flight-first",
      action,
      resourceDigest,
      now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const first = await adapters.executionStartStore.reserveExecutionStart(firstReservation.input);
    expect(first).toMatchObject({
      reserved: true,
      permitIssued: true,
      startPermitKey: { status: "active", algorithm: "Ed25519" },
    });

    let signerCalls = 0;
    await runInDurableObject(firstReservation.stub, instance => {
      const originalSigner = instance.env.ADMISSION_SIGNER;
      instance.env.ADMISSION_SIGNER = {
        fetch: async request => {
          const url = new URL(request.url);
          if (url.pathname === "/internal/v1/sign") {
            signerCalls += 1;
            instance.ctx.storage.sql.exec(
              "UPDATE tenant_directory_execution_signing_keys SET status = 'revoked', updated_at = ? WHERE tenant_id = ? AND key_id = ? AND status = 'active'",
              now + 10, tenantId, first.startPermitKey.keyId,
            );
          }
          return originalSigner.fetch(request);
        },
      };
    });

    const secondReservation = await makeReservationInput({
      tenantId,
      projectId,
      principalId,
      taskId: "task-start-key-revoked-in-flight-second",
      action,
      resourceDigest,
      startReservationId: "start-reservation-key-revoked-in-flight-second",
      claimOperationId: "claim-operation-key-revoked-in-flight-second",
      now: now + 11,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const result = await adapters.executionStartStore.reserveExecutionStart(secondReservation.input);
    expect(signerCalls).toBe(1);
    expect(result).toMatchObject({
      reserved: true,
      permitIssued: false,
      startReservationId: secondReservation.input.startReservationId,
      permitErrorCode: "EXECUTION_START_SIGNER_UNAVAILABLE",
    });
    expect(result.startPermit).toBeNull();

    await runInDurableObject(secondReservation.stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id = ? AND key_id = ?",
        tenantId, first.startPermitKey.keyId,
      ).toArray()).toEqual([{ status: "revoked" }]);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, secondReservation.input.taskId,
      ).one().count).toBe(1);
    });
  });

  it("denies membership revocation before reservation without creating a reservation", async () => {
    const tenantId = "tenant-start-revoked";
    const projectId = "project-start-revoked";
    const principalId = "principal-start-revoked";
    const taskId = "task-start-revoked";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-revoked");
    const now = Date.now();
    await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    await configureDirectory(tenantId);
    const adapters = adaptersFor(tenantId);
    await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(
        "beginMembershipRevocation", tenantId, null, now + 3,
        { principalId, expectedVersion: 1, transitionId: "transition-start-revoked" },
      ),
      tenantId, principalId, expectedVersion: 1,
      transitionId: "transition-start-revoked", now: now + 3,
    });
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 4,
    });

    const result = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
    expect(result).toEqual({ reserved: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" });
    await runInDurableObject(reservation.stub, instance => {
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_start_reservations",
      ).one().count).toBe(0);
    });
  });

  it("denies a changed or disabled policy before reservation", async () => {
    const tenantId = "tenant-start-policy";
    const projectId = "project-start-policy";
    const principalId = "principal-start-policy";
    const taskId = "task-start-policy";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-policy");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    await configureDirectory(tenantId);
    const adapters = adaptersFor(tenantId);
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(
        "upsertProjectPolicy", tenantId, projectId, now + 3,
        { projectId, principalId, action, resourceDigest, effect: "deny", policyVersion: "policy-v2", status: "active", expectedVersion: policy.version },
      ),
      tenantId, projectId, principalId, action, resourceDigest,
      effect: "deny", policyVersion: "policy-v2", status: "active",
      expectedVersion: policy.version, now: now + 3,
    });
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 4,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const result = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
    expect(result).toEqual({ reserved: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" });
    await runInDurableObject(reservation.stub, instance => {
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_start_reservations",
      ).one().count).toBe(0);
    });
  });

  it("rejects reservation-id substitution and a second reservation for the same Task lease generation", async () => {
    const tenantId = "tenant-start-conflict";
    const projectId = "project-start-conflict";
    const principalId = "principal-start-conflict";
    const taskId = "task-start-conflict";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-conflict");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    await configureDirectory(tenantId);
    const adapters = adaptersFor(tenantId);
    const firstInput = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const firstResult = await adapters.executionStartStore.reserveExecutionStart(firstInput.input);
    expect(firstResult, "first reservation response: " + JSON.stringify(firstResult))
      .toMatchObject({ reserved: true, replay: false });

    const substitutions = [
      { principalId: "principal-substitute" },
      { membershipVersion: firstInput.input.membershipVersion + 1 },
      { action: "task.delete" },
      (() => {
        const substitutedDigest = "0".repeat(64);
        return {
          resourceDigest: substitutedDigest,
          policyRuleResourceDigest: substitutedDigest,
        };
      })(),
      { admissionReceiptJti: "admission-jti-substitute" },
      { executorId: "executor-substitute" },
      { leaseGeneration: firstInput.input.leaseGeneration + 1 },
      { startReservationId: "start-reservation-substitute" },
      { claimOperationId: "claim-operation-substitute" },
    ];
    for (const substitution of substitutions) {
      const reusedAssertion = await adapters.executionStartStore.reserveExecutionStart({
        ...firstInput.input,
        ...substitution,
      });
      expect(reusedAssertion).toMatchObject({
        reserved: false,
        reason: "AUTHENTICATED_LEDGER_REQUIRED",
      });
    }

    const operationIdReuse = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest,
      executorId: "executor-operation-substitute",
      startReservationId: "start-reservation-operation-substitute",
      claimOperationId: firstInput.input.claimOperationId,
      now: now + 3,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const operationConflict = await adapters.executionStartStore.reserveExecutionStart(operationIdReuse.input);
    expect(operationConflict).toMatchObject({
      reserved: false,
      conflict: true,
      reason: "CLAIM_OPERATION_CONFLICT",
    });

    const secondInput = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest,
      startReservationId: "start-reservation-second",
      claimOperationId: "claim-operation-second-" + taskId,
      now: now + 4,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const second = await adapters.executionStartStore.reserveExecutionStart(secondInput.input);
    expect(second).toMatchObject({ reserved: false, conflict: true, reason: "START_RESERVATION_CONFLICT" });
  });

  it("fails closed when the signer returns a malformed tenant execution key envelope", async () => {
    const tenantId = "tenant-malformed-execution-key-envelope";
    const projectId = "project-malformed-execution-key-envelope";
    const principalId = "principal-malformed-execution-key-envelope";
    const taskId = "task-malformed-execution-key-envelope";
    const action = "task.create";
    const resourceDigest = await sha256("resource-malformed-execution-key-envelope");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });

    let originalSigner;
    await runInDurableObject(reservation.stub, instance => {
      originalSigner = instance.env.ADMISSION_SIGNER;
      instance.env.ADMISSION_SIGNER = {
        fetch: async request => {
          const body = await request.json();
          return new Response(JSON.stringify({
            version: 1,
            tenantId: body.tenantId,
            keyId: body.keyId,
            wrappingKeyId: "wrap-test-key",
            publicKey: "malformed-public-key",
            kdfSalt: "malformed-salt",
            iv: "malformed-iv",
            wrappedPrivateKey: "malformed-envelope",
          }), { status: 200, headers: { "content-type": "application/json" } });
        },
      };
    });

    try {
      const result = await adapters.executionStartStore.reserveExecutionStart(reservation.input);
      expect(result).toMatchObject({
        reserved: true,
        replay: false,
        permitIssued: false,
        startReservationId: reservation.input.startReservationId,
        permitErrorCode: "EXECUTION_START_SIGNER_UNAVAILABLE",
        startPermit: null,
      });
      await runInDurableObject(reservation.stub, instance => {
        expect(instance.ctx.storage.sql.exec(
          "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=?",
          tenantId,
        ).toArray()).toEqual([{ status: "provisioning" }]);
      });
    } finally {
      await runInDurableObject(reservation.stub, instance => {
        instance.env.ADMISSION_SIGNER = originalSigner;
      });
    }
  });

  it("rotates the tenant Ed25519 signing key idempotently and retains the prior key for verification only", async () => {
    const tenantId = "tenant-signing-key-rotation";
    const projectId = "project-signing-key-rotation";
    const principalId = "principal-signing-key-rotation";
    const taskId = "task-signing-key-rotation";
    const action = "task.create";
    const resourceDigest = await sha256("resource-signing-key-rotation");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const firstInput = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const first = await adapters.executionStartStore.reserveExecutionStart(firstInput.input);
    expect(first).toMatchObject({ reserved: true });
    const activeKeyId = await runInDurableObject(firstInput.stub, instance => instance.ctx.storage.sql.exec(
      "SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id = ? AND status = 'active'",
      tenantId,
    ).one().key_id);

    const rotationNow = Date.now();
    const rotation = {
      tenantId,
      expectedActiveKeyId: activeKeyId,
      newKeyId: "exec-rotation-" + crypto.randomUUID(),
      rotationId: "rotation-" + crypto.randomUUID(),
      verifyOnlyUntil: rotationNow + 10_000,
      now: rotationNow,
    };
    const target = {
      rotationId: rotation.rotationId,
      expectedActiveKeyId: rotation.expectedActiveKeyId,
      newKeyId: rotation.newKeyId,
      verifyOnlyUntil: rotation.verifyOnlyUntil,
    };
    const request = {
      ...rotation,
      assertion: await adminAssertion("rotateExecutionSigningKey", tenantId, null, rotation.now, target),
    };

    const rotated = await adapters.provisioningStore.rotateExecutionSigningKey(request);
    expect(rotated).toMatchObject({
      rotated: true,
      replay: false,
      tenantId,
      rotationId: rotation.rotationId,
      previousKey: { keyId: rotation.expectedActiveKeyId, status: "verify_only", verifyOnlyUntil: rotation.verifyOnlyUntil },
      activeKey: { keyId: rotation.newKeyId, status: "active", algorithm: "Ed25519" },
    });

    // Idempotent replay preserves the immutable rotation target but needs a fresh server-time assertion.
    const replayNow = Date.now();
    const replayRequest = {
      ...rotation,
      now: replayNow,
      assertion: await adminAssertion("rotateExecutionSigningKey", tenantId, null, replayNow, target),
    };
    const replay = await adapters.provisioningStore.rotateExecutionSigningKey(replayRequest);
    expect(replay).toMatchObject({ rotated: true, replay: true, rotationId: rotation.rotationId });

    const activeRevokeNow = Date.now();
    const activeRevokeTarget = {
      keyId: rotation.newKeyId,
      force: true,
      reasonCode: "emergency_compromise",
    };
    await expect(adapters.provisioningStore.revokeExecutionSigningKey({
      tenantId,
      ...activeRevokeTarget,
      now: activeRevokeNow,
      assertion: await adminAssertion(
        "revokeExecutionSigningKey", tenantId, null, activeRevokeNow, activeRevokeTarget,
      ),
    })).rejects.toMatchObject({ code: "EXECUTION_SIGNING_KEY_STATE_INVALID" });

    const revokeTarget = {
      keyId: rotation.expectedActiveKeyId,
      force: false,
      reasonCode: "grace_expired",
    };
    const earlyRevokeNow = Date.now();
    await expect(adapters.provisioningStore.revokeExecutionSigningKey({
      tenantId,
      ...revokeTarget,
      now: earlyRevokeNow,
      assertion: await adminAssertion(
        "revokeExecutionSigningKey", tenantId, null, earlyRevokeNow, revokeTarget,
      ),
    })).rejects.toMatchObject({ code: "EXECUTION_SIGNING_KEY_GRACE_ACTIVE" });

    await new Promise(resolve => setTimeout(resolve, Math.max(0, rotation.verifyOnlyUntil - Date.now() + 10)));
    const revokeNow = Date.now();
    const revoked = await adapters.provisioningStore.revokeExecutionSigningKey({
      tenantId,
      ...revokeTarget,
      now: revokeNow,
      assertion: await adminAssertion(
        "revokeExecutionSigningKey", tenantId, null, revokeNow, revokeTarget,
      ),
    });
    expect(revoked).toMatchObject({ revoked: true, replay: false, keyId: rotation.expectedActiveKeyId, status: "revoked" });

    const revokeReplayNow = Date.now();
    const revokeReplay = await adapters.provisioningStore.revokeExecutionSigningKey({
      tenantId,
      ...revokeTarget,
      now: revokeReplayNow,
      assertion: await adminAssertion(
        "revokeExecutionSigningKey", tenantId, null, revokeReplayNow, revokeTarget,
      ),
    });
    expect(revokeReplay).toMatchObject({ revoked: true, replay: true, keyId: rotation.expectedActiveKeyId });

    await runInDurableObject(firstInput.stub, instance => {
      expect(instance.ctx.storage.sql.exec(
        "SELECT key_id, status, verify_only_until FROM tenant_directory_execution_signing_keys WHERE tenant_id = ? ORDER BY key_id",
        tenantId,
      ).toArray()).toEqual(expect.arrayContaining([
        { key_id: rotation.expectedActiveKeyId, status: "revoked", verify_only_until: rotation.verifyOnlyUntil },
        { key_id: rotation.newKeyId, status: "active", verify_only_until: null },
      ]));
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_key_rotations WHERE tenant_id = ? AND rotation_id = ? AND status = 'completed'",
        tenantId, rotation.rotationId,
      ).one().count).toBe(1);
    });
  });

  it("rewraps every tenant envelope in bounded resumable batches and records per-tenant completion", async () => {
    const tenantId = "tenant-envelope-rewrap";
    const projectId = "project-envelope-rewrap";
    const principalId = "principal-envelope-rewrap";
    const taskId = "task-envelope-rewrap";
    const action = "task.create";
    const resourceDigest = await sha256("resource-envelope-rewrap");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const firstInput = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const first = await adapters.executionStartStore.reserveExecutionStart(firstInput.input);
    expect(first).toMatchObject({ reserved: true });

    const activeKeyId = await runInDurableObject(firstInput.stub, instance => instance.ctx.storage.sql.exec(
      "SELECT key_id FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'",
      tenantId,
    ).one().key_id);
    const rotation = {
      tenantId,
      expectedActiveKeyId: activeKeyId,
      newKeyId: "exec-rewrap-" + crypto.randomUUID(),
      rotationId: "rotation-rewrap-" + crypto.randomUUID(),
      verifyOnlyUntil: now + 24 * 60 * 60 * 1000,
      now: now + 3,
    };
    const rotationTarget = {
      rotationId: rotation.rotationId,
      expectedActiveKeyId: rotation.expectedActiveKeyId,
      newKeyId: rotation.newKeyId,
      verifyOnlyUntil: rotation.verifyOnlyUntil,
    };
    await adapters.provisioningStore.rotateExecutionSigningKey({
      ...rotation,
      assertion: await adminAssertion("rotateExecutionSigningKey", tenantId, null, rotation.now, rotationTarget),
    });

    const targetWrappingKeyId = "test-wrapping-key-v2";
    await runInDurableObject(firstInput.stub, instance => {
      instance.env.ADMISSION_SIGNER = {
        async fetch(request) {
          const body = await request.json();
          return Response.json({
            rewrapped: true,
            envelope: {
              ...body.envelope,
              wrappingKeyId: body.targetWrappingKeyId,
            },
          });
        },
      };
    });

    const operationId = "rewrap-" + crypto.randomUUID();
    async function runBatch(batchSize) {
      const batchNow = Date.now();
      const assertion = await adminAssertion(
        "rewrapExecutionSigningKeys",
        tenantId,
        null,
        batchNow,
        { operationId, targetWrappingKeyId },
      );
      return adapters.provisioningStore.rewrapExecutionSigningKeys({
        tenantId, operationId, targetWrappingKeyId, batchSize, now: batchNow, assertion,
      });
    }

    const firstBatch = await runBatch(1);
    expect(firstBatch).toMatchObject({
      tenantId, operationId, targetWrappingKeyId,
      tenantComplete: false, processedThisBatch: 1, scannedCount: 1,
    });

    const rotationDuringRewrap = {
      tenantId,
      expectedActiveKeyId: rotation.newKeyId,
      newKeyId: "exec-rewrap-blocked-" + crypto.randomUUID(),
      rotationId: "rotation-rewrap-blocked-" + crypto.randomUUID(),
      verifyOnlyUntil: now + 24 * 60 * 60 * 1000,
      now: Date.now(),
    };
    const blockedTarget = {
      rotationId: rotationDuringRewrap.rotationId,
      expectedActiveKeyId: rotationDuringRewrap.expectedActiveKeyId,
      newKeyId: rotationDuringRewrap.newKeyId,
      verifyOnlyUntil: rotationDuringRewrap.verifyOnlyUntil,
    };
    await expect(adapters.provisioningStore.rotateExecutionSigningKey({
      ...rotationDuringRewrap,
      assertion: await adminAssertion(
        "rotateExecutionSigningKey", tenantId, null,
        rotationDuringRewrap.now, blockedTarget,
      ),
    })).rejects.toMatchObject({ code: "EXECUTION_KEY_REWRAP_IN_PROGRESS" });

    const secondBatch = await runBatch(1);
    expect(secondBatch).toMatchObject({
      tenantComplete: true, processedThisBatch: 1, scannedCount: 2,
    });
    const replay = await runBatch(1);
    expect(replay).toMatchObject({
      tenantComplete: true, replay: true, processedThisBatch: 0, scannedCount: 2,
    });

    const state = await runInDurableObject(firstInput.stub, instance => ({
      envelopes: instance.ctx.storage.sql.exec(
        "SELECT key_id, envelope_json FROM tenant_directory_execution_signing_keys WHERE tenant_id=? ORDER BY key_id",
        tenantId,
      ).toArray().map(row => ({ keyId: row.key_id, envelope: JSON.parse(row.envelope_json) })),
      operation: instance.ctx.storage.sql.exec(
        "SELECT status, scanned_count FROM tenant_directory_execution_key_rewrap_operations WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).one(),
    }));
    expect(state.envelopes).toHaveLength(2);
    expect(state.envelopes.every(row => row.envelope.wrappingKeyId === targetWrappingKeyId)).toBe(true);
    expect(state.operation).toEqual({ status: "completed", scanned_count: 2 });
  });

  it("serializes revocation and reservation on one TenantDirectory transaction boundary", async () => {
    const tenantId = "tenant-start-race";
    const projectId = "project-start-race";
    const principalId = "principal-start-race";
    const taskId = "task-start-race";
    const action = "task.create";
    const resourceDigest = await sha256("resource-start-race");
    const now = Date.now();
    const { policy } = await provisionAllow(tenantId, projectId, principalId, action, resourceDigest, now);
    const adapters = adaptersFor(tenantId);
    const reservation = await makeReservationInput({
      tenantId, projectId, principalId, taskId, action, resourceDigest, now: now + 2,
      policyScopeEpoch: policy.policyScopeEpoch,
      policyRuleVersion: policy.version,
      policyDecisionId: policy.decisionId,
      policyRuleResourceDigest: resourceDigest,
    });
    const revocation = {
      assertion: await adminAssertion(
        "beginMembershipRevocation", tenantId, null, now + 2,
        { principalId, expectedVersion: 1, transitionId: "transition-start-race" },
      ),
      tenantId, principalId, expectedVersion: 1,
      transitionId: "transition-start-race", now: now + 2,
    };

    const [reserved, revoked] = await Promise.all([
      adapters.executionStartStore.reserveExecutionStart(reservation.input)
        .then(value => ({ ok: true, value }), error => ({ ok: false, code: error.code })),
      adapters.provisioningStore.beginMembershipRevocation(revocation),
    ]);
    expect(revoked).toMatchObject({ pending: true, replay: false });

    await runInDurableObject(reservation.stub, instance => {
      const rows = instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id FROM tenant_directory_execution_start_reservations WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, taskId,
      ).toArray();
      if (reserved.ok && reserved.value.reserved === true) {
        expect(rows).toEqual([{ start_reservation_id: reservation.input.startReservationId }]);
      } else {
        expect(reserved.ok).toBe(true);
        expect(reserved.value).toMatchObject({
          reserved: false,
          reason: "EXECUTION_START_AUTHORIZATION_STALE",
        });
        expect(rows).toEqual([]);
      }
    });
  });
});
