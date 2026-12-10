import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

const keyId = "registryA";
const policyRevision = 7;
const WORKER_KEY_SET = JSON.stringify({ test: "e".repeat(64) });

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
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_PUBLIC_KEYS = publicKeySet;
    instance.env.TENANT_DIRECTORY_REGISTRY_PERMIT_KEY_POLICY = JSON.stringify({
      revision: policyRevision,
      activeKid: keyId,
      verifyOnlyUntil: {},
    });
    instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEY_SET;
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
    });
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


async function makeRegistryOutboxClaim({
  tenantId,
  projectId,
  taskId,
  operationId,
  outboxId,
  claimRequestId,
  leaseMs = 60_000,
  nowMs = Date.now(),
} = {}) {
  const environment = "staging";
  const requestDigest = await sha256Canonical({
    environment, tenantId, projectId, taskId, operationId, outboxId, claimRequestId, leaseMs,
  });
  const assertion = await createAgentWorkerAssertion(WORKER_KEY_SET, "test", {
    subject: "orchestrator-ledger",
    operation: "claimRegistryOperationOutbox",
    tenantId,
    projectId,
    taskId,
    operationId,
    outboxId,
    claimRequestId,
    requestDigest,
    leaseMs,
    nowMs,
  });
  return {
    environment, tenantId, projectId, taskId, operationId, outboxId,
    claimRequestId, requestDigest, leaseMs, assertion, nowMs,
  };
}

describe("TenantDirectory Registry outbox claim fencing", () => {
  it("atomically claims one READY outbox row and replays the exact claim without advancing its generation", async () => {
    const tenantId = "tenant-registry-outbox-claim";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const outboxId = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT outbox_id FROM tenant_directory_registry_operation_outbox WHERE operation_id=?",
        prepared.operationId,
      ).one().outbox_id);
    const claim = await makeRegistryOutboxClaim({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationId: prepared.operationId,
      outboxId,
      claimRequestId: "registry-claim-request-001",
    });

    const first = await stub.claimRegistryOperationOutbox(claim);
    expect(first).toMatchObject({
      claimed: true,
      replayed: false,
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationId: prepared.operationId,
      outboxId,
      claimRequestId: claim.claimRequestId,
      requestDigest: claim.requestDigest,
      claimGeneration: 1,
      attemptCount: 1,
    });
    expect(first.leaseUntil).toBeGreaterThan(claim.nowMs);

    const replay = await stub.claimRegistryOperationOutbox(claim);
    expect(replay).toMatchObject({
      claimed: true,
      replayed: true,
      claimGeneration: first.claimGeneration,
      leaseUntil: first.leaseUntil,
      requestDigest: claim.requestDigest,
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
      outboxState: "LEASED",
      eventRevision: 1,
    });

    const competitor = await makeRegistryOutboxClaim({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationId: prepared.operationId,
      outboxId,
      claimRequestId: "registry-claim-request-competitor",
    });
    expect(await stub.claimRegistryOperationOutbox(competitor)).toMatchObject({
      claimed: false,
      replayed: false,
      reason: "OUTBOX_ALREADY_LEASED",
    });

    const row = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_generation, attempt_count, lease_until " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        outboxId,
      ).one());
    expect(row).toMatchObject({
      delivery_state: "LEASED",
      claim_generation: 1,
      attempt_count: 1,
      lease_until: first.leaseUntil,
    });
  });



  it("does not automatically reclaim an expired ambiguous delivery lease", async () => {
    const tenantId = "tenant-registry-outbox-expired-lease";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const outboxId = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT outbox_id FROM tenant_directory_registry_operation_outbox WHERE operation_id=?",
        prepared.operationId,
      ).one().outbox_id);
    const claim = await makeRegistryOutboxClaim({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationId: prepared.operationId,
      outboxId,
      claimRequestId: "registry-claim-expiring-001",
      leaseMs: 1000,
    });
    const first = await stub.claimRegistryOperationOutbox(claim);
    expect(first).toMatchObject({ claimed: true, claimGeneration: 1, attemptCount: 1 });

    await new Promise(resolve => setTimeout(resolve, 1100));
    const afterExpiry = await stub.claimRegistryOperationOutbox(claim);
    expect(afterExpiry).toMatchObject({
      claimed: false,
      replayed: false,
      reason: "OUTBOX_CLAIM_EXPIRED_REQUIRES_RECONCILIATION",
    });
    const row = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_generation, attempt_count, lease_until " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        outboxId,
      ).one());
    expect(row).toMatchObject({
      delivery_state: "LEASED",
      claim_generation: 1,
      attempt_count: 1,
      lease_until: first.leaseUntil,
    });
  });

  it("rejects a claim assertion substituted across operation scope without mutating the outbox", async () => {
    const tenantId = "tenant-registry-outbox-substitution";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const outboxId = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT outbox_id FROM tenant_directory_registry_operation_outbox WHERE operation_id=?",
        prepared.operationId,
      ).one().outbox_id);
    const substituted = await makeRegistryOutboxClaim({
      tenantId,
      projectId: prepared.projectId,
      taskId: prepared.taskId,
      operationId: "op-substituted-operation",
      outboxId,
      claimRequestId: "registry-claim-request-substituted",
    });

    const outcome = await runInDurableObject(stub, async instance => {
      try {
        await instance.claimRegistryOperationOutbox(substituted);
        return { rejected: false, code: null };
      } catch (error) {
        return { rejected: true, code: error?.code ?? null };
      }
    });
    expect(outcome).toEqual({
      rejected: true,
      code: "TENANT_DIRECTORY_REGISTRY_OUTBOX_SCOPE_MISMATCH",
    });
    const row = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_generation, attempt_count " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        outboxId,
      ).one());
    expect(row).toMatchObject({
      delivery_state: "READY",
      claim_generation: 0,
      attempt_count: 0,
    });
  });
});
