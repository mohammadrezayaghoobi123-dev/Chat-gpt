import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion, verifyRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";
import { createTenantRegistryAssertion } from "../identity/tenant-registry-assertion.js";
import { taskRegistryLinkageDigest } from "../orchestrator-admission.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { TenantDirectory } from "../identity/tenant-directory.js";

const keyId = "registryA";
const policyRevision = 7;

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function makeRegistryPermit({
  keyPair,
  tenantId,
  projectId = "project-registry-001",
  taskId = "task-registry-001",
  operationType = "execution_start",
  schedulerNamespace = "scheduler-default",
  scheduledWindow = "window-001",
  attemptNumber = 1,
  permitId = "trp-permit-001",
  permitJti = "trp-jti-001",
  tenantRevision = 1,
  pauseEpoch = 0,
  policyVersion = "policy-v1",
  nowMs = Date.now(),
  permitKeyPolicyRevision = policyRevision,
} = {}) {
  const operationIdentity = {
    environment: "staging",
    tenantId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
  };
  const identityDigest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(operationIdentity)),
  ));
  const operationId = "op-" + Array.from(identityDigest,
    byte => byte.toString(16).padStart(2, "0")).join("");
  identityDigest.fill(0);
  const operationPayload = {
    tenantId,
    projectId,
    taskId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
  };
  const requestDigest = await sha256Canonical(operationPayload);
  const issuedAt = Math.floor(nowMs / 1000);
  const claims = {
    v: 1,
    iss: "tenant-registry",
    aud: "tenant-directory",
    purpose: "tenant-registry-operation",
    op: "acceptRegistryOperation",
    env: "staging",
    tenantId,
    projectId,
    taskId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
    operationId,
    permitId,
    attemptNumber,
    tenantRevision,
    pauseEpoch,
    policyVersion,
    permitKeyPolicyRevision,
    requestDigest,
    iat: issuedAt,
    exp: issuedAt + 30,
    jti: permitJti,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "trp1." + keyId + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  ));
  return {
    permit: signingInput + "." + encodeBase64Url(signature),
    operationPayload,
    operationId,
    requestDigest,
    permitId,
    permitJti,
    attemptNumber,
    tenantId,
    projectId,
    taskId,
  };
}

async function prepareDirectory(tenantId) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  const keyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  );
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  const publicKeySet = JSON.stringify({ [keyId]: encodeBase64Url(publicKey) });
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ENVIRONMENT = "staging";
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = JSON.stringify({ workerA: "a".repeat(64) });
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS = publicKeySet;
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY = JSON.stringify({
      revision: policyRevision,
      activeKid: keyId,
      verifyOnlyUntil: {},
    });
  });
  return { stub, keyPair };
}

async function registryOperationCounts(stub, tenantId) {
  return runInDurableObject(stub, instance => {
    const row = instance.ctx.storage.sql.exec(
      "SELECT " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operations WHERE tenant_id = ?) AS roots, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_attempts WHERE tenant_id = ?) AS attempts, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_outbox WHERE tenant_id = ?) AS outbox, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_events WHERE tenant_id = ?) AS events, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_permit_jtis WHERE tenant_id = ?) AS jtis, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_scope_locks WHERE tenant_id = ?) AS locks",
      tenantId,
      tenantId,
      tenantId,
      tenantId,
      tenantId,
      tenantId,
    ).one();
    return {
      roots: Number(row.roots),
      attempts: Number(row.attempts),
      outbox: Number(row.outbox),
      events: Number(row.events),
      jtis: Number(row.jtis),
      locks: Number(row.locks),
    };
  });
}

describe("TenantDirectory Registry operation acceptance", () => {
  it("atomically persists the operation root, permit attempt, ready outbox, and acceptance event", async () => {
    const tenantId = "tenant-registry-operation-accept";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });

    const result = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
      nowMs: Date.now(),
    });

    expect(result).toMatchObject({
      accepted: true,
      replayed: false,
      state: "ACCEPTED",
      tenantId,
      environment: "staging",
      operationId: prepared.operationId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
      attemptNumber: 1,
      permitId: prepared.permitId,
      permitJti: prepared.permitJti,
      requestDigest: prepared.requestDigest,
    });
    expect(await registryOperationCounts(stub, tenantId)).toEqual({
      roots: 1,
      attempts: 1,
      outbox: 1,
      events: 1,
      jtis: 1,
      locks: 1,
    });
    const durableRows = await runInDurableObject(stub, instance => ({
      root: instance.ctx.storage.sql.exec(
        "SELECT operation_id, tenant_id, environment, operation_type, scheduler_namespace, " +
        "scheduled_window, project_id, task_id, request_digest, acceptance_id " +
        "FROM tenant_directory_registry_operations WHERE operation_id = ?",
        prepared.operationId,
      ).toArray()[0],
      attempt: instance.ctx.storage.sql.exec(
        "SELECT operation_id, attempt_number, permit_id, permit_jti, request_digest, " +
        "tenant_revision, pause_epoch, policy_version, permit_key_policy_revision " +
        "FROM tenant_directory_registry_operation_attempts WHERE operation_id = ?",
        prepared.operationId,
      ).toArray()[0],
      outbox: instance.ctx.storage.sql.exec(
        "SELECT operation_id, attempt_number, delivery_state, claim_generation, attempt_count " +
        "FROM tenant_directory_registry_operation_outbox WHERE operation_id = ?",
        prepared.operationId,
      ).toArray()[0],
      event: instance.ctx.storage.sql.exec(
        "SELECT operation_id, aggregate_revision, event_type, from_state, to_state, request_digest " +
        "FROM tenant_directory_registry_operation_events WHERE operation_id = ?",
        prepared.operationId,
      ).toArray()[0],
    }));
    expect(durableRows.root).toMatchObject({
      operation_id: prepared.operationId,
      tenant_id: tenantId,
      environment: "staging",
      operation_type: "execution_start",
      scheduler_namespace: "scheduler-default",
      scheduled_window: "window-001",
      project_id: prepared.projectId,
      task_id: prepared.taskId,
      request_digest: prepared.requestDigest,
    });
    expect(durableRows.attempt).toMatchObject({
      operation_id: prepared.operationId,
      attempt_number: 1,
      permit_id: prepared.permitId,
      permit_jti: prepared.permitJti,
      request_digest: prepared.requestDigest,
      tenant_revision: 1,
      pause_epoch: 0,
      policy_version: "policy-v1",
      permit_key_policy_revision: policyRevision,
    });
    expect(durableRows.outbox).toMatchObject({
      operation_id: prepared.operationId,
      attempt_number: 1,
      delivery_state: "READY",
      claim_generation: 0,
      attempt_count: 0,
    });
    expect(durableRows.event).toMatchObject({
      operation_id: prepared.operationId,
      aggregate_revision: 1,
      event_type: "registry.operation.accepted",
      from_state: null,
      to_state: "ACCEPTED",
      request_digest: prepared.requestDigest,
    });
  });

  it("exposes a tenant-bound, integrity-checked acceptance receipt without treating it as terminal", async () => {
    const tenantId = "tenant-registry-operation-read-receipt";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });

    const receipt = await stub.getRegistryOperationReceipt({
      operationId: prepared.operationId,
      tenantId,
      environment: "staging",
      requestDigest: prepared.requestDigest,
    });
    expect(receipt).toMatchObject({
      found: true,
      valid: true,
      terminal: false,
      environment: "staging",
      tenantId,
      operationId: prepared.operationId,
      requestDigest: prepared.requestDigest,
      operationState: "ACCEPTED",
      outboxState: "READY",
      attemptNumber: 1,
      eventRevision: 1,
      sourceLedgerReceiptDigest: null,
      projectId: prepared.operationPayload.projectId,
      taskId: prepared.operationPayload.taskId,
      operationType: prepared.operationPayload.operationType,
      schedulerNamespace: prepared.operationPayload.schedulerNamespace,
      scheduledWindow: prepared.operationPayload.scheduledWindow,
      outboxId: expect.any(String),
    });
    expect(receipt.outboxId).toBeTruthy();
    expect(receipt.eventId).toBeTruthy();

    const substituted = await stub.getRegistryOperationReceipt({
      operationId: prepared.operationId,
      tenantId,
      environment: "staging",
      requestDigest: "f".repeat(64),
    });
    expect(substituted).toMatchObject({
      found: true,
      valid: false,
      terminal: false,
    });
  });

  it("returns the original accepted operation for an exact expired permit replay", async () => {
    const tenantId = "tenant-registry-operation-expired-replay";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const nowMs = Date.now();
    const prepared = await makeRegistryPermit({ keyPair, tenantId, nowMs });
    const first = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });

    const replay = await runInDurableObject(stub, async instance => {
      const originalNow = Date.now;
      Date.now = () => nowMs + 40_000;
      try {
        return await instance.acceptRegistryOperation({
          permit: prepared.permit,
          operationPayload: prepared.operationPayload,
        });
      } finally {
        Date.now = originalNow;
      }
    });

    expect(replay).toMatchObject({
      accepted: true,
      replayed: true,
      state: "ACCEPTED",
      operationId: prepared.operationId,
      acceptanceId: first.acceptanceId,
      permitJti: prepared.permitJti,
    });
    expect(await registryOperationCounts(stub, tenantId)).toEqual({
      roots: 1,
      attempts: 1,
      outbox: 1,
      events: 1,
      jtis: 1,
      locks: 1,
    });
  });

  it("rejects a consumed JTI substituted onto different operation content", async () => {
    const tenantId = "tenant-registry-operation-jti-substitution";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const first = await makeRegistryPermit({ keyPair, tenantId });
    await stub.acceptRegistryOperation({
      permit: first.permit,
      operationPayload: first.operationPayload,
    });

    const substituted = await makeRegistryPermit({
      keyPair,
      tenantId,
      taskId: "task-registry-substituted",
      permitId: first.permitId,
      permitJti: first.permitJti,
    });
    expect(substituted.operationId).toBe(first.operationId);
    expect(substituted.requestDigest).not.toBe(first.requestDigest);
    const substitutedOutcome = await runInDurableObject(stub, async instance => {
      try {
        await instance.acceptRegistryOperation({
          permit: substituted.permit,
          operationPayload: substituted.operationPayload,
        });
        return { rejected: false };
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });
    expect(substitutedOutcome).toEqual({
      rejected: true,
      code: "TENANT_DIRECTORY_REGISTRY_PERMIT_REPLAY_CONFLICT",
    });
    expect(await registryOperationCounts(stub, tenantId)).toEqual({
      roots: 1,
      attempts: 1,
      outbox: 1,
      events: 1,
      jtis: 1,
      locks: 1,
    });
  });

  it("blocks a later scheduled window while the prior tenant operation scope is unresolved", async () => {
    const tenantId = "tenant-registry-operation-cross-window";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const first = await makeRegistryPermit({ keyPair, tenantId });
    await stub.acceptRegistryOperation({
      permit: first.permit,
      operationPayload: first.operationPayload,
    });

    const laterWindow = await makeRegistryPermit({
      keyPair,
      tenantId,
      scheduledWindow: "window-002",
      permitId: "trp-permit-window-002",
      permitJti: "trp-jti-window-002",
    });
    expect(laterWindow.operationId).not.toBe(first.operationId);
    const laterWindowOutcome = await runInDurableObject(stub, async instance => {
      try {
        await instance.acceptRegistryOperation({
          permit: laterWindow.permit,
          operationPayload: laterWindow.operationPayload,
        });
        return { rejected: false };
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });
    expect(laterWindowOutcome).toEqual({
      rejected: true,
      code: "TENANT_DIRECTORY_REGISTRY_OPERATION_SCOPE_BUSY",
    });
    expect(await registryOperationCounts(stub, tenantId)).toEqual({
      roots: 1,
      attempts: 1,
      outbox: 1,
      events: 1,
      jtis: 1,
      locks: 1,
    });
  });

  it("rolls back every acceptance record when the append-only event insert fails", async () => {
    const tenantId = "tenant-registry-operation-rollback";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const rollbackOutcome = await runInDurableObject(stub, async instance => {
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER test_registry_operation_event_abort " +
        "BEFORE INSERT ON tenant_directory_registry_operation_events " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_REGISTRY_OPERATION_EVENT_ABORT'); END",
      );
      try {
        await instance.acceptRegistryOperation({
          permit: prepared.permit,
          operationPayload: prepared.operationPayload,
        });
        return { rejected: false, code: null };
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });
    expect(rollbackOutcome.rejected).toBe(true);

    expect(await registryOperationCounts(stub, tenantId)).toEqual({
      roots: 0,
      attempts: 0,
      outbox: 0,
      events: 0,
      jtis: 0,
      locks: 0,
    });
    const auditCount = await runInDurableObject(stub, instance => Number(
      instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_audit_events " +
        "WHERE tenant_id=? AND operation='acceptRegistryOperation'",
        tenantId,
      ).one().count,
    ));
    expect(auditCount).toBe(0);
  });


  it("rejects a Registry permit whose tenant does not match the Durable Object namespace", async () => {
    const namespaceTenantId = "tenant-registry-namespace-bound";
    const permitTenantId = "tenant-registry-other-tenant";
    const { stub, keyPair } = await prepareDirectory(namespaceTenantId);
    const prepared = await makeRegistryPermit({
      keyPair,
      tenantId: permitTenantId,
    });
    const actualNamespaceName = await runInDurableObject(
      stub,
      instance => instance.ctx.id?.name ?? null,
    );
    expect(actualNamespaceName).toBe(namespaceTenantId);

    const outcome = await runInDurableObject(stub, async instance => {
      try {
        await instance.acceptRegistryOperation({
          permit: prepared.permit,
          operationPayload: prepared.operationPayload,
        });
        return { rejected: false, code: null };
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });

    expect(outcome).toEqual({
      rejected: true,
      code: "TENANT_DIRECTORY_NAMESPACE_MISMATCH",
    });
    expect(await registryOperationCounts(stub, permitTenantId)).toEqual({
      roots: 0,
      attempts: 0,
      outbox: 0,
      events: 0,
      jtis: 0,
      locks: 0,
    });
  });


  it("fails closed on exact replay when its original Directory audit event is missing", async () => {
    const tenantId = "tenant-registry-operation-audit-replay";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const first = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    expect(first.accepted).toBe(true);

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER tenant_directory_audit_no_delete");
      sql.exec(
        "DELETE FROM tenant_directory_audit_events WHERE event_id = " +
        "(SELECT audit_event_id FROM tenant_directory_registry_operations WHERE operation_id = ?)",
        prepared.operationId,
      );
    });

    const replayOutcome = await runInDurableObject(stub, async instance => {
      try {
        await instance.acceptRegistryOperation({
          permit: prepared.permit,
          operationPayload: prepared.operationPayload,
        });
        return { rejected: false, code: null };
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });
    expect(replayOutcome).toEqual({
      rejected: true,
      code: "TENANT_DIRECTORY_REGISTRY_STATE_CORRUPT",
    });
    expect(await registryOperationCounts(stub, tenantId)).toEqual({
      roots: 1,
      attempts: 1,
      outbox: 1,
      events: 1,
      jtis: 1,
      locks: 1,
    });
  });

});


const workerAssertionKeyId = "workerA";
const workerAssertionKeySet = JSON.stringify({ [workerAssertionKeyId]: "a".repeat(64) });

async function makeRegistryOutboxClaim(prepared, {
  claimRequestId = "claim-request-registry-001",
  leaseMs = 30_000,
  outboxId,
  nowMs = Date.now(),
  assertionOverrides = {},
} = {}) {
  const scope = {
    subject: "orchestrator-ledger",
    operation: "claimRegistryOperationOutbox",
    tenantId: prepared.tenantId,
    projectId: prepared.projectId,
    taskId: prepared.taskId,
    operationId: prepared.operationId,
    attemptNumber: prepared.attemptNumber,
    environment: "staging",
    outboxId,
    claimRequestId,
    requestDigest: prepared.requestDigest,
    leaseMs,
    nowMs,
    ...assertionOverrides,
  };
  const assertion = await createAgentWorkerAssertion(workerAssertionKeySet, workerAssertionKeyId, scope);
  return {
    tenantId: prepared.tenantId,
    environment: "staging",
    operationId: prepared.operationId,
    attemptNumber: prepared.attemptNumber,
    outboxId,
    claimRequestId,
    requestDigest: prepared.requestDigest,
    leaseMs,
    assertion,
  };
}

describe("TenantDirectory Registry Outbox service-owned claim contract", () => {
  it("atomically claims READY work and replays the exact active claim without advancing its fence", async () => {
    const tenantId = "tenant-registry-outbox-claim";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({ permit: prepared.permit, operationPayload: prepared.operationPayload });
    const input = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const first = await stub.claimRegistryOperationOutbox(input);
    expect(first).toMatchObject({
      claimed: true, replay: false, tenantId, operationId: prepared.operationId,
      outboxId: input.outboxId, claimRequestId: input.claimRequestId,
      claimPrincipal: "orchestrator-ledger", claimGeneration: 1, deliveryState: "LEASED",
    });
    expect(first.leaseUntil).toBeGreaterThan(Date.now());
    const replay = await stub.claimRegistryOperationOutbox(input);
    expect(replay).toMatchObject({
      claimed: true, replay: true, claimRequestId: input.claimRequestId,
      claimPrincipal: "orchestrator-ledger", claimGeneration: first.claimGeneration,
      claimAssertionJti: first.claimAssertionJti,
      claimEventId: first.claimEventId,
      leaseUntil: first.leaseUntil, deliveryState: "LEASED",
    });
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT delivery_state, claim_generation, attempt_count, claim_request_id, claim_principal, lease_until, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?) AS claim_events, " +
      "(SELECT request_digest FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS claim_event_digest " +
      "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      input.outboxId,
      input.outboxId,
      input.outboxId,
    ).toArray()[0]);
    expect(row).toMatchObject({
      delivery_state: "LEASED", claim_generation: 1, attempt_count: 1,
      claim_request_id: input.claimRequestId, claim_principal: "orchestrator-ledger", lease_until: first.leaseUntil,
      claim_events: 1,
      claim_event_digest: prepared.requestDigest,
    });
  });

  it("returns only the exact live, provenance-verified Registry claim context for admission signing", async () => {
    const tenantId = "tenant-registry-admission-context";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const claimed = await stub.claimRegistryOperationOutbox(claimInput);
    expect(claimed).toMatchObject({ claimed: true, deliveryState: "LEASED", claimGeneration: 1 });

    const contextInput = {
      tenantId,
      environment: "staging",
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      requestDigest: prepared.requestDigest,
    };
    const context = await stub.getRegistryAdmissionReservationContext(contextInput);
    expect(context).toMatchObject({
      found: true,
      valid: true,
      tenantId,
      environment: "staging",
      operationId: prepared.operationId,
      operationType: "execution_start",
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      registryOperationDigest: prepared.requestDigest,
      claimRequestId: claimInput.claimRequestId,
      claimPrincipal: "orchestrator-ledger",
      claimGeneration: 1,
      claimAssertionJti: expect.any(String),
      claimEventId: expect.any(String),
    });
    expect(context.claimLeaseUntil).toBeGreaterThan(Date.now());

    const mismatchedDigest = await stub.getRegistryAdmissionReservationContext({
      ...contextInput,
      requestDigest: "f".repeat(64),
    });
    expect(mismatchedDigest).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_CLAIM_CONTEXT_INVALID",
    });
  });

  it("rejects expired, non-LEASED, and unmatched Registry claim contexts", async () => {
    const tenantId = "tenant-registry-admission-context-negative";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId,
      leaseMs: 1_000,
    });
    const claimed = await stub.claimRegistryOperationOutbox(claimInput);
    expect(claimed).toMatchObject({ claimed: true, deliveryState: "LEASED" });
    const contextInput = {
      tenantId,
      environment: "staging",
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      requestDigest: prepared.requestDigest,
    };

    const wrongAttempt = await stub.getRegistryAdmissionReservationContext({
      ...contextInput,
      attemptNumber: prepared.attemptNumber + 1,
    });
    expect(wrongAttempt).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_CLAIM_NOT_FOUND",
    });

    const wrongOutbox = await stub.getRegistryAdmissionReservationContext({
      ...contextInput,
      outboxId: accepted.outboxId + "-substituted",
    });
    expect(wrongOutbox).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_CLAIM_NOT_FOUND",
    });

    await new Promise(resolve => setTimeout(resolve, 1_100));
    const expired = await stub.getRegistryAdmissionReservationContext(contextInput);
    expect(expired).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_CLAIM_CONTEXT_INVALID",
    });
  });

  it("rejects an ACKNOWLEDGED Outbox as a Registry admission claim context", async () => {
    const tenantId = "tenant-registry-admission-context-non-leased";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const claimed = await stub.claimRegistryOperationOutbox(claimInput);
    expect(claimed).toMatchObject({ claimed: true, deliveryState: "LEASED" });

    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_directory_registry_operation_outbox SET delivery_state='ACKNOWLEDGED' WHERE outbox_id=?",
        accepted.outboxId,
      );
    });
    const context = await stub.getRegistryAdmissionReservationContext({
      tenantId,
      environment: "staging",
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      requestDigest: prepared.requestDigest,
    });
    expect(context).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_CLAIM_CONTEXT_INVALID",
    });
  });

  it("preserves VERIFIED provenance for complete v15 claim events during the v16 upgrade", async () => {
    const tenantId = "tenant-registry-v16-preserve-v15-proof";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({ permit: prepared.permit, operationPayload: prepared.operationPayload });
    const input = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const claimed = await stub.claimRegistryOperationOutbox(input);
    expect(claimed.claimed).toBe(true);

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      // Reconstruct a v15 database with a complete immutable claim event.
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (17, 18)");
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_insert_guard");
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_no_update");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_claim_events DROP COLUMN provenance_status");
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (16, 18)");
      instance.ensureSchema();
    });

    const event = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT request_digest, claim_principal, claim_assertion_jti, provenance_status " +
      "FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=1",
      accepted.outboxId,
    ).toArray()[0]);
    expect(event).toMatchObject({
      request_digest: prepared.requestDigest,
      claim_principal: "orchestrator-ledger",
      claim_assertion_jti: expect.any(String),
      provenance_status: "VERIFIED_V16",
    });
  });

  it("rolls back v16 provenance DDL and promotion when the v16 marker write fails", async () => {
    const tenantId = "tenant-registry-v16-marker-rollback";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const claimed = await stub.claimRegistryOperationOutbox(claimInput);
    expect(claimed.claimed).toBe(true);

    const v15GuardSql = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (17, 18)");
      const guardSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' " +
        "AND name='tenant_directory_registry_operation_claim_events_insert_guard'",
      ).one().sql;
      const provenanceClause = "AND NEW.provenance_status='VERIFIED_V16' ";
      if (typeof guardSql !== "string" || !guardSql.includes(provenanceClause)) {
        throw new Error("Expected the canonical v16 provenance insert guard.");
      }
      const v15Guard = guardSql.replace(provenanceClause, "");
      const noUpdateSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' " +
        "AND name='tenant_directory_registry_operation_claim_events_no_update'",
      ).one().sql;
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_insert_guard");
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_no_update");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_claim_events DROP COLUMN provenance_status");
      sql.exec(v15Guard);
      sql.exec(noUpdateSql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (16, 18)");
      sql.exec(
        "CREATE TRIGGER tenant_directory_test_block_v16_marker " +
        "BEFORE INSERT ON tenant_directory_schema_migrations WHEN NEW.version=16 " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_FORCE_V16_MARKER_ROLLBACK'); END",
      );
      return v15Guard;
    });

    const readV15State = async () => runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        version: Number(sql.exec(
          "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
        ).one().version ?? 0),
        eventColumns: sql.exec(
          "PRAGMA table_info(tenant_directory_registry_operation_claim_events)",
        ).toArray().map(row => row.name),
        event: sql.exec(
          "SELECT request_digest, claim_principal, claim_assertion_jti, claim_generation, claim_request_id " +
          "FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=1",
          accepted.outboxId,
        ).one(),
        insertGuard: sql.exec(
          "SELECT sql FROM sqlite_master WHERE type='trigger' " +
          "AND name='tenant_directory_registry_operation_claim_events_insert_guard'",
        ).one().sql,
        noUpdateGuard: sql.exec(
          "SELECT sql FROM sqlite_master WHERE type='trigger' " +
          "AND name='tenant_directory_registry_operation_claim_events_no_update'",
        ).one().sql,
      };
    });

    const before = await readV15State();
    expect(before.version).toBe(15);
    expect(before.eventColumns).not.toContain("provenance_status");
    expect(before.insertGuard).toBe(v15GuardSql);
    expect(before.event).toMatchObject({
      request_digest: prepared.requestDigest,
      claim_principal: "orchestrator-ledger",
      claim_assertion_jti: expect.any(String),
      claim_generation: 1,
      claim_request_id: claimInput.claimRequestId,
    });

    // Failure injection at the provenance-promotion UPDATE, before the
    // v16 migration marker. DDL, VERIFIED_V16 backfill, and append-only trigger
    // replacement must all roll back to the exact v15 state.
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_directory_test_block_v16_provenance_promotion " +
        "BEFORE UPDATE ON tenant_directory_registry_operation_claim_events " +
        "WHEN NEW.provenance_status='VERIFIED_V16' " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_FORCE_V16_PROVENANCE_PROMOTION'); END",
      );
    });
    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow("TEST_FORCE_V16_PROVENANCE_PROMOTION");
    expect(await readV15State()).toEqual(before);
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_directory_test_block_v16_provenance_promotion");
    });

    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow("TEST_FORCE_V16_MARKER_ROLLBACK");

    const afterRollback = await readV15State();
    expect(afterRollback).toEqual(before);

    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_directory_test_block_v16_marker");
    });
    await runInDurableObject(stub, instance => instance.ensureSchema());

    const upgraded = await runInDurableObject(stub, instance => ({
      version: Number(instance.ctx.storage.sql.exec(
        "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
      ).one().version ?? 0),
      event: instance.ctx.storage.sql.exec(
        "SELECT request_digest, claim_principal, claim_assertion_jti, provenance_status " +
        "FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? AND claim_generation=1",
        accepted.outboxId,
      ).one(),
    }));
    expect(upgraded.version).toBe(18);
    expect(upgraded.event).toMatchObject({
      request_digest: prepared.requestDigest,
      claim_principal: "orchestrator-ledger",
      claim_assertion_jti: expect.any(String),
      provenance_status: "VERIFIED_V16",
    });
  });

  it("does not allow a different claim request to take over an unexpired service lease", async () => {
    const tenantId = "tenant-registry-outbox-active-owner";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({ permit: prepared.permit, operationPayload: prepared.operationPayload });
    const firstInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId, claimRequestId: "claim-request-first" });
    const first = await stub.claimRegistryOperationOutbox(firstInput);
    expect(first.claimed).toBe(true);
    const competingInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId, claimRequestId: "claim-request-competing" });
    const competing = await stub.claimRegistryOperationOutbox(competingInput);
    expect(competing).toMatchObject({
      claimed: false, reason: "REGISTRY_OUTBOX_LEASE_ACTIVE", claimGeneration: first.claimGeneration,
    });
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT claim_request_id, claim_generation, attempt_count FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      firstInput.outboxId,
    ).toArray()[0]);
    expect(row).toMatchObject({ claim_request_id: firstInput.claimRequestId, claim_generation: 1, attempt_count: 1 });
  });

  it("does not reclaim an expired lease without authoritative reconciliation", async () => {
    const tenantId = "tenant-registry-outbox-reclaim";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({ permit: prepared.permit, operationPayload: prepared.operationPayload });
    const firstNow = Date.now();
    const firstInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId, claimRequestId: "claim-request-before-expiry", leaseMs: 1_000, nowMs: firstNow,
    });
    const first = await runInDurableObject(stub, async instance => {
      const originalNow = Date.now; Date.now = () => firstNow;
      try { return await instance.claimRegistryOperationOutbox(firstInput); }
      finally { Date.now = originalNow; }
    });
    expect(first).toMatchObject({ claimed: true, claimGeneration: 1 });

    const expiredNow = first.leaseUntil + 1;
    const secondInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId, claimRequestId: "claim-request-after-expiry", leaseMs: 5_000, nowMs: expiredNow,
    });
    const blocked = await runInDurableObject(stub, async instance => {
      const originalNow = Date.now; Date.now = () => expiredNow;
      try { return await instance.claimRegistryOperationOutbox(secondInput); }
      finally { Date.now = originalNow; }
    });
    expect(blocked).toMatchObject({
      claimed: false,
      reason: "REGISTRY_OUTBOX_RECONCILIATION_REQUIRED",
      claimGeneration: 1,
    });

    const finalState = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT claim_request_id, claim_principal, claim_generation, attempt_count, claim_request_digest, claim_assertion_jti, lease_until " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        accepted.outboxId,
      ).toArray()[0],
      events: instance.ctx.storage.sql.exec(
        "SELECT claim_generation, claim_request_id, request_digest, claim_assertion_jti, provenance_status FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation",
        accepted.outboxId,
      ).toArray(),
    }));
    expect(finalState.row).toMatchObject({
      claim_request_id: firstInput.claimRequestId,
      claim_principal: "orchestrator-ledger",
      claim_generation: 1,
      attempt_count: 1,
      claim_request_digest: prepared.requestDigest,
      lease_until: first.leaseUntil,
    });
    expect(finalState.row.claim_assertion_jti).toMatch(/^jti-/);
    expect(finalState.events).toHaveLength(1);
    expect(finalState.events[0]).toMatchObject({
      claim_generation: 1,
      claim_request_id: firstInput.claimRequestId,
      request_digest: prepared.requestDigest,
      claim_assertion_jti: finalState.row.claim_assertion_jti,
      provenance_status: "VERIFIED_V16",
    });
  });

  it("fails closed on tenant, digest, operation, outbox, claim-request, and assertion substitution", async () => {
    const tenantId = "tenant-registry-outbox-substitution";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({ permit: prepared.permit, operationPayload: prepared.operationPayload });
    const valid = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const variants = [
      { ...valid, tenantId: "tenant-registry-other" },
      { ...valid, requestDigest: "f".repeat(64) },
      { ...valid, operationId: "operation-substituted" },
      { ...valid, outboxId: "outbox-substituted" },
      { ...valid, claimRequestId: "claim-request-substituted" },
      { ...valid, assertion: valid.assertion.slice(0, -1) + (valid.assertion.endsWith("A") ? "B" : "A") },
    ];
    for (const variant of variants) {
      const outcome = await runInDurableObject(stub, async instance => {
        try { await instance.claimRegistryOperationOutbox(variant); return { rejected: false }; }
        catch (error) { return { rejected: true, code: error?.code ?? null }; }
      });
      expect(outcome.rejected).toBe(true);
    }
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT delivery_state, claim_generation, attempt_count, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?) AS claim_events " +
      "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      valid.outboxId, valid.outboxId,
    ).toArray()[0]);
    expect(row).toMatchObject({ delivery_state: "READY", claim_generation: 0, attempt_count: 0, claim_events: 0 });
  });

  it("serializes concurrent competing claim requests to exactly one active generation", async () => {
    const tenantId = "tenant-registry-outbox-concurrent";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({ permit: prepared.permit, operationPayload: prepared.operationPayload });
    const firstInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId, claimRequestId: "claim-request-concurrent-a",
    });
    const secondInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId, claimRequestId: "claim-request-concurrent-b",
    });
    const results = await Promise.all([
      stub.claimRegistryOperationOutbox(firstInput),
      stub.claimRegistryOperationOutbox(secondInput),
    ]);
    expect(results.filter(result => result.claimed === true)).toHaveLength(1);
    expect(results.filter(result => result.claimed === false)).toHaveLength(1);
    const state = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_generation, attempt_count FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        accepted.outboxId,
      ).toArray()[0],
      events: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?",
        accepted.outboxId,
      ).one().count),
    }));
    expect(state.row).toMatchObject({ delivery_state: "LEASED", claim_generation: 1, attempt_count: 1 });
    expect(state.events).toBe(1);
  });

  it("discovers only the active Registry operation from its authoritative Directory scope", async () => {
    const tenantId = "tenant-registry-discovery";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });

    const discovered = await stub.discoverActiveRegistryOperation({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      environment: "staging",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
    });
    expect(discovered).toMatchObject({
      found: true,
      valid: true,
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationId: accepted.operationId,
      acceptanceId: accepted.acceptanceId,
      requestDigest: accepted.requestDigest,
      outboxId: accepted.outboxId,
      attemptNumber: 1,
      eventId: accepted.eventId,
    });

    const wrongTask = await stub.discoverActiveRegistryOperation({
      tenantId,
      projectId: prepared.projectId,
      taskId: "task-not-this-one",
      environment: "staging",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
    });
    expect(wrongTask).toMatchObject({
      found: false,
      valid: false,
      reason: "DIRECTORY_ACTIVE_OPERATION_NOT_FOUND",
    });

    const wrongTenant = await runInDurableObject(stub, instance => {
      try {
        return instance.discoverActiveRegistryOperation({
          tenantId: "tenant-registry-other",
          projectId: prepared.projectId,
          taskId: prepared.taskId,
          environment: "staging",
          operationType: "execution_start",
          schedulerNamespace: "scheduler-default",
        });
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });
    expect(wrongTenant).toMatchObject({ rejected: true, code: "TENANT_DIRECTORY_NAMESPACE_MISMATCH" });
  });

  it("fails closed when the matching Registry outbox is acknowledged or held", async () => {
    for (const deliveryState of ["ACKNOWLEDGED", "OPERATOR_HOLD"]) {
      const tenantId = `tenant-registry-discovery-${deliveryState.toLowerCase()}`;
      const { stub, keyPair } = await prepareDirectory(tenantId);
      const prepared = await makeRegistryPermit({ keyPair, tenantId });
      const accepted = await stub.acceptRegistryOperation({
        permit: prepared.permit,
        operationPayload: prepared.operationPayload,
      });
      const claimInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
      const claimed = await stub.claimRegistryOperationOutbox(claimInput);
      expect(claimed).toMatchObject({ claimed: true, deliveryState: "LEASED" });

      await runInDurableObject(stub, instance => {
        instance.ctx.storage.sql.exec(
          "UPDATE tenant_directory_registry_operation_outbox SET delivery_state=? WHERE outbox_id=?",
          deliveryState,
          accepted.outboxId,
        );
      });

      const discovered = await stub.discoverActiveRegistryOperation({
        tenantId,
        projectId: prepared.projectId,
        taskId: prepared.taskId,
        environment: "staging",
        operationType: "execution_start",
        schedulerNamespace: "scheduler-default",
      });
      expect(discovered).toMatchObject({
        found: true,
        valid: false,
        operatorHold: true,
        reason: "DIRECTORY_ACTIVE_OPERATION_RECEIPT_INVALID",
      });
    }
  });

  it("fails closed when acceptance audit evidence for a matching Registry operation is missing", async () => {
    const tenantId = "tenant-registry-discovery-invalid-receipt";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER tenant_directory_audit_no_delete");
      sql.exec(
        "DELETE FROM tenant_directory_audit_events WHERE event_id=(" +
        "SELECT audit_event_id FROM tenant_directory_registry_operations WHERE operation_id=?)",
        accepted.operationId,
      );
    });

    const discovered = await stub.discoverActiveRegistryOperation({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      environment: "staging",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
    });
    expect(discovered).toMatchObject({
      found: true,
      valid: false,
      operatorHold: true,
      reason: "DIRECTORY_ACTIVE_OPERATION_RECEIPT_INVALID",
    });
  });

});


describe("TenantDirectory task-scoped Registry discovery", () => {
  it("derives the scheduler namespace from the single authoritative accepted operation", async () => {
    const tenantId = "tenant-registry-task-discovery";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({
      keyPair, tenantId, schedulerNamespace: "scheduler-authoritative",
    });
    await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });

    const discovered = await stub.discoverUniqueActiveRegistryOperation({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      environment: "staging",
      operationType: "execution_start",
    });

    expect(discovered).toMatchObject({
      found: true,
      valid: true,
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      environment: "staging",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-authoritative",
      operationId: prepared.operationId,
      requestDigest: prepared.requestDigest,
      outboxState: "READY",
    });
  });

  it("fails closed when no operation or more than one namespace matches the Task", async () => {
    const tenantId = "tenant-registry-task-discovery-ambiguous";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const absent = await stub.discoverUniqueActiveRegistryOperation({
      tenantId,
      projectId: "project-registry-001",
      taskId: "task-registry-001",
      environment: "staging",
      operationType: "execution_start",
    });
    expect(absent).toMatchObject({
      found: false,
      valid: false,
      reason: "DIRECTORY_ACTIVE_OPERATION_NOT_FOUND",
    });

    const first = await makeRegistryPermit({
      keyPair, tenantId, schedulerNamespace: "scheduler-a", scheduledWindow: "window-a",
      permitId: "trp-permit-a", permitJti: "trp-jti-a",
    });
    const second = await makeRegistryPermit({
      keyPair, tenantId, schedulerNamespace: "scheduler-b", scheduledWindow: "window-b",
      permitId: "trp-permit-b", permitJti: "trp-jti-b",
    });
    await stub.acceptRegistryOperation({ permit: first.permit, operationPayload: first.operationPayload });
    await stub.acceptRegistryOperation({ permit: second.permit, operationPayload: second.operationPayload });

    const ambiguous = await stub.discoverUniqueActiveRegistryOperation({
      tenantId,
      projectId: first.projectId,
      taskId: first.taskId,
      environment: "staging",
      operationType: "execution_start",
    });
    expect(ambiguous).toMatchObject({
      found: false,
      valid: false,
      ambiguous: true,
      reason: "DIRECTORY_ACTIVE_OPERATION_AMBIGUOUS",
    });
  });
});


describe("TenantDirectory Registry adapter task-scoped discovery", () => {
  it("exposes authoritative discovery while enforcing its selected-tenant boundary", async () => {
    const tenantId = "tenant-registry-adapter-discovery";
    const { keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({
      keyPair, tenantId, schedulerNamespace: "scheduler-from-directory",
      permitId: "trp-permit-adapter", permitJti: "trp-jti-adapter",
    });
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const adapter = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
    const result = await adapter.registryAdmissionStore.discoverUniqueActiveOperation({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      environment: "staging",
      operationType: "execution_start",
    });
    expect(result).toMatchObject({
      found: true,
      valid: true,
      schedulerNamespace: "scheduler-from-directory",
      operationId: prepared.operationId,
    });
    await expect(adapter.registryAdmissionStore.discoverUniqueActiveOperation({
      tenantId: "tenant-registry-substituted",
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      environment: "staging",
      operationType: "execution_start",
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
  });
});


describe("OrchestratorLedger pre-admission Registry claim intent", () => {
  it("reuses the exact persisted claim assertion after Directory succeeds but Ledger loses the response", async () => {
    const tenantId = "tenant-ledger-registry-claim-replay";
    const projectId = "project-ledger-registry-claim";
    const taskId = "task-ledger-registry-claim";
    const workerKeySet = JSON.stringify({ workerA: "a".repeat(64) });
    const { stub: directory, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({
      keyPair, tenantId, projectId, taskId,
      schedulerNamespace: "scheduler-ledger-claim",
      permitId: "trp-ledger-claim", permitJti: "trp-jti-ledger-claim",
    });
    await directory.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });

    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("ledger-" + tenantId),
    );
    await runInDurableObject(ledger, instance => {
      instance.env.TENANT_DIRECTORY_ENVIRONMENT = "staging";
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeySet;
      instance.env.LEDGER_WORKER_ASSERTION_ACTIVE_KID = "workerA";
    });
    const schedulerAssertion = await createAgentWorkerAssertion(workerKeySet, "workerA", {
      subject: "orchestrator-scheduler",
      operation: "prepareRegistryClaimForAdmission",
      tenantId,
      projectId,
      taskId,
      nowMs: Date.now(),
    });

    const originalClaim = TenantDirectory.prototype.claimRegistryOperationOutbox;
    const intercept = vi.spyOn(TenantDirectory.prototype, "claimRegistryOperationOutbox")
      .mockImplementation(async function (input) {
        await originalClaim.call(this, input);
        throw new Error("simulated lost response after Directory commit");
      });
    const first = await ledger.prepareRegistryClaimForAdmission({
      tenantId, projectId, taskId, schedulerAssertion,
    });
    intercept.mockRestore();

    expect(first).toMatchObject({
      registryRequired: true,
      claimed: false,
      reason: "REGISTRY_CLAIM_AUTHORITY_UNAVAILABLE",
    });
    const preparedIntent = await runInDurableObject(ledger, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, claim_request_id, claim_assertion, claim_assertion_jti " +
        "FROM orchestrator_registry_claim_attempts WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, projectId, taskId,
      ).toArray()[0],
    );
    expect(preparedIntent).toMatchObject({ status: "PREPARED" });
    expect(preparedIntent.claim_assertion).toMatch(/^v2\./);
    expect(preparedIntent.claim_assertion_jti).toMatch(/^jti-/);
    const exactAssertion = preparedIntent.claim_assertion;
    const exactJti = preparedIntent.claim_assertion_jti;
    const exactRequestId = preparedIntent.claim_request_id;

    await evictDurableObject(ledger);
    const replay = await ledger.prepareRegistryClaimForAdmission({
      tenantId, projectId, taskId, schedulerAssertion,
    });
    expect(replay).toMatchObject({
      registryRequired: true,
      claimed: true,
      replay: true,
      claimRequestId: exactRequestId,
      claimAssertionJti: exactJti,
      claimGeneration: 1,
    });
    const claimedIntent = await runInDurableObject(ledger, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT status, claim_request_id, claim_assertion, claim_assertion_jti, claim_generation, claim_event_id " +
        "FROM orchestrator_registry_claim_attempts WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, projectId, taskId,
      ).toArray()[0],
    );
    expect(claimedIntent).toMatchObject({
      status: "CLAIMED",
      claim_request_id: exactRequestId,
      claim_assertion: exactAssertion,
      claim_assertion_jti: exactJti,
      claim_generation: 1,
    });
    expect(claimedIntent.claim_event_id).toBeTruthy();
  });
});


describe("TenantDirectory historical Registry admission reservation proof", () => {
  it("persists and re-verifies the signed reservation against the real Directory Durable Object", async () => {
    const tenantId = "tenant-registry-historical-reservation-proof";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, { outboxId: accepted.outboxId });
    const claim = await stub.claimRegistryOperationOutbox(claimInput);
    expect(claim).toMatchObject({ claimed: true, deliveryState: "LEASED", claimGeneration: 1 });

    // A historical admission reservation is not terminal evidence. The real
    // Directory operation-receipt API must remain explicitly non-terminal
    // until a distinct, verifiable Ledger Terminal Receipt / Directory ACK
    // protocol is implemented.
    const operationReceiptBeforeTerminalAck = await stub.getRegistryOperationReceipt({
      operationId: prepared.operationId,
      tenantId,
      environment: "staging",
      requestDigest: prepared.requestDigest,
    });
    expect(operationReceiptBeforeTerminalAck).toMatchObject({
      found: true,
      valid: true,
      terminal: false,
      sourceLedgerReceiptDigest: null,
    });

    const context = await stub.getRegistryAdmissionReservationContext({
      tenantId,
      environment: "staging",
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      requestDigest: prepared.requestDigest,
    });
    expect(context).toMatchObject({ found: true, valid: true });

    const reservationKeyId = "reservationA";
    const reservationKeyPair = await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    );
    // Preserve the raw WebCrypto JWKs: some runtimes expose optional JWK
    // members as own properties with undefined values. The signer/verifier must
    // normalize those values without accepting defined unsupported key material.
    const privateJwk = await crypto.subtle.exportKey("jwk", reservationKeyPair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", reservationKeyPair.publicKey);
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS =
        JSON.stringify({ [reservationKeyId]: publicJwk });
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS =
        JSON.stringify({ [reservationKeyId]: { status: "active" } });
    });

    // Obtain the acceptance digest from a real TenantRegistry Durable Object,
    // not from a test-generated placeholder.
    const registryStub = env.TENANT_REGISTRY.get(
      env.TENANT_REGISTRY.idFromName("tenant-directory-reservation-proof-registry"),
    );
    const tenantRegistryKeys = { registryA: "c".repeat(64) };
    const tenantRegistryKeyPolicy = { activeKid: "registryA", verifyOnlyUntil: {} };
    await runInDurableObject(registryStub, instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(tenantRegistryKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(tenantRegistryKeyPolicy);
    });
    const registrationChangeId = "register-" + tenantId;
    const registrationTarget = {
      changeId: registrationChangeId,
      lifecycleState: "pending",
      policyVersion: "policy-v1",
      namespaceBindingDigest: prepared.requestDigest,
    };
    const registrationAssertion = await createTenantRegistryAssertion(
      tenantRegistryKeys,
      "registryA",
      {
        subject: "tenant-registry-provisioner",
        operation: "registerTenant",
        environment: "staging",
        tenantId,
        target: registrationTarget,
        nowMs: Date.now(),
      },
    );
    await registryStub.registerTenant({
      tenantId,
      changeId: registrationChangeId,
      policyVersion: registrationTarget.policyVersion,
      namespaceBindingDigest: registrationTarget.namespaceBindingDigest,
      assertion: registrationAssertion,
    });
    await runInDurableObject(registryStub, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_tenants SET lifecycle_state = 'active' WHERE tenant_id = ?",
        tenantId,
      );
    });
    const admissionTarget = {
      expectedTenantRevision: 1,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
      attemptNumber: prepared.attemptNumber,
      permitJti: "esp-registry-permit-" + tenantId,
      pauseEpoch: 0,
      policyVersion: "policy-v1",
      permitKeyPolicyRevision: 1,
      requestDigest: prepared.requestDigest,
    };
    const admissionAssertion = await createTenantRegistryAssertion(
      tenantRegistryKeys,
      "registryA",
      {
        subject: "tenant-registry-permit-admitter",
        operation: "reservePermitAdmission",
        environment: "staging",
        tenantId,
        target: admissionTarget,
        nowMs: Date.now(),
      },
    );
    const registryAdmission = await registryStub.reservePermitAdmission({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      ...admissionTarget,
      assertion: admissionAssertion,
    });
    expect(registryAdmission).toMatchObject({
      accepted: true,
      operationId: prepared.operationId,
      requestDigest: prepared.requestDigest,
    });
    const registryAcceptanceReceipt = await registryStub.getPermitAdmissionAcceptanceReceipt({
      tenantId,
      operationId: prepared.operationId,
      requestDigest: prepared.requestDigest,
    });
    expect(registryAcceptanceReceipt).toMatchObject({ found: true, valid: true });
    const acceptanceReceiptDigest = registryAcceptanceReceipt.acceptanceReceiptDigest;
    expect(acceptanceReceiptDigest).toMatch(/^[a-f0-9]{64}$/);
    await evictDurableObject(registryStub);
    const acceptanceReceiptAfterEviction = await registryStub.getPermitAdmissionAcceptanceReceipt({
      tenantId,
      operationId: prepared.operationId,
      requestDigest: prepared.requestDigest,
    });
    expect(acceptanceReceiptAfterEviction).toMatchObject({
      found: true,
      valid: true,
      acceptanceReceiptDigest,
    });

    const admissionId = registryAcceptanceReceipt.admissionId;
    const linkage = {
      linkageVersion: 1,
      tenantId,
      projectId: context.projectId,
      taskId: context.taskId,
      environment: "staging",
      admissionId,
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      registryOperationDigest: context.registryOperationDigest,
      registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
      claimRequestId: context.claimRequestId,
      claimPrincipal: context.claimPrincipal,
      claimGeneration: context.claimGeneration,
      claimAssertionJti: context.claimAssertionJti,
      claimLeaseUntil: context.claimLeaseUntil,
    };
    const registryLinkageDigest = await taskRegistryLinkageDigest(linkage);
    const issuedAt = Math.floor(Date.now() / 1000);
    // RFC 8037 identifies Ed25519 JWKs with the JOSE alg value "EdDSA".
    // Accept that standard metadata and reject a conflicting algorithm.
    await expect(createRegistryAdmissionReservationAssertion(
      { ...privateJwk, alg: "RS256" },
      reservationKeyId,
      {},
    )).rejects.toMatchObject({ code: "REGISTRY_ADMISSION_RESERVATION_KEY_INVALID" });
    await expect(createRegistryAdmissionReservationAssertion(
      { ...privateJwk, alg: "Ed25519" },
      reservationKeyId,
      {},
    )).rejects.toMatchObject({ code: "REGISTRY_ADMISSION_RESERVATION_KEY_INVALID" });

    expect(privateJwk.alg).toBe("EdDSA");
    const reservationClaims = {
      v: 1,
      iss: "platform-admission-directory-signer",
      aud: "tenant-directory",
      sub: "service:platform-admission-directory-signer",
      operation: "reserveRegistryAdmission",
      admissionId,
      tenantId,
      projectId: context.projectId,
      taskId: context.taskId,
      environment: "staging",
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      registryOperationDigest: context.registryOperationDigest,
      registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
      registryLinkageDigest,
      claimRequestId: context.claimRequestId,
      claimPrincipal: context.claimPrincipal,
      claimGeneration: context.claimGeneration,
      claimAssertionJti: context.claimAssertionJti,
      claimLeaseUntil: context.claimLeaseUntil,
      iat: issuedAt,
      exp: issuedAt + 20,
      jti: "reservation-jti-historical-proof-001",
    };
    const assertion = await createRegistryAdmissionReservationAssertion(
      privateJwk,
      reservationKeyId,
      reservationClaims,
    );
    const expectedReservationScope = Object.fromEntries(
      Object.entries(reservationClaims).filter(([key]) =>
        !["v", "iss", "aud", "sub", "operation", "iat", "exp", "jti"].includes(key),
      ),
    );
    const verifiedRawJwk = await verifyRegistryAdmissionReservationAssertion(
      assertion,
      { [reservationKeyId]: publicJwk },
      { [reservationKeyId]: { status: "active" } },
      expectedReservationScope,
      Date.now(),
    );
    expect(verifiedRawJwk).toMatchObject({ ...reservationClaims, keyId: reservationKeyId });

    const reserved = await stub.reserveRegistryAdmission({
      admissionId,
      tenantId,
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      assertion,
    });
    expect(reserved).toMatchObject({
      reserved: true,
      replay: false,
      admissionId,
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
    });

    await evictDurableObject(stub);
    const proof = await stub.getRegistryAdmissionReservation({ admissionId, tenantId });
    expect(proof).toMatchObject({
      found: true,
      valid: true,
      admissionId,
      tenantId,
      projectId: context.projectId,
      taskId: context.taskId,
      environment: "staging",
      operationId: prepared.operationId,
      outboxId: accepted.outboxId,
      attemptNumber: prepared.attemptNumber,
      registryOperationDigest: context.registryOperationDigest,
      registryAcceptanceReceiptDigest: acceptanceReceiptDigest,
      registryLinkageDigest,
      reservationAssertionJti: "reservation-jti-historical-proof-001",
      reservationKeyId,
      reservedAt: expect.any(Number),
      reservationDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    const storedReservation = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT reservation_key_snapshot, reservation_key_snapshot_digest FROM tenant_directory_registry_admission_reservations WHERE admission_id=? AND tenant_id=?",
        admissionId, tenantId,
      ).one(),
    );
    const keySnapshot = JSON.parse(storedReservation.reservation_key_snapshot);
    expect(keySnapshot).toMatchObject({
      v: 1,
      tenantId,
      admissionId,
      keyId: reservationKeyId,
      statusAtReservation: "active",
      publicJwk: JSON.parse(JSON.stringify(publicJwk)),
    });
    expect(storedReservation.reservation_key_snapshot_digest).toBe(await sha256Canonical(keySnapshot));

    // Key removal/rotation must not erase the reservation-time trust decision.
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS = JSON.stringify({});
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({});
    });
    const rotatedProof = await stub.getRegistryAdmissionReservation({ admissionId, tenantId });
    expect(rotatedProof).toMatchObject({ found: true, valid: true, reservationKeyId });

    // Explicit revocation remains authoritative even for a historical snapshot.
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS =
        JSON.stringify({ [reservationKeyId]: { status: "revoked" } });
    });
    const revokedProof = await stub.getRegistryAdmissionReservation({ admissionId, tenantId });
    expect(revokedProof).toMatchObject({
      found: true,
      valid: false,
      reason: "DIRECTORY_REGISTRY_ADMISSION_ASSERTION_INVALID",
    });
  });
});
