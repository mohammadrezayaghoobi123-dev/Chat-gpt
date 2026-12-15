import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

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
      leaseUntil: first.leaseUntil, deliveryState: "LEASED",
    });
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT delivery_state, claim_generation, attempt_count, claim_request_id, claim_principal, claim_request_digest, claim_assertion_jti, lease_until, " +
      "(SELECT COUNT(*) FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?) AS claim_events, " +
      "(SELECT request_digest FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS claim_event_digest, " +
      "(SELECT claim_request_digest FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS event_claim_request_digest, " +
      "(SELECT claim_assertion_jti FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS event_claim_assertion_jti, " +
      "(SELECT provenance_status FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS claim_event_provenance_status, " +
      "(SELECT project_id FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS claim_event_project_id, " +
      "(SELECT task_id FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation DESC LIMIT 1) AS claim_event_task_id " +
      "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      input.outboxId,
      input.outboxId,
      input.outboxId,
      input.outboxId,
      input.outboxId,
      input.outboxId,
      input.outboxId,
      input.outboxId,
    ).toArray()[0]);
    expect(row).toMatchObject({
      delivery_state: "LEASED", claim_generation: 1, attempt_count: 1,
      claim_request_id: input.claimRequestId, claim_principal: "orchestrator-ledger", lease_until: first.leaseUntil,
      claim_events: 1,
      claim_event_digest: prepared.requestDigest,
      claim_event_provenance_status: "VERIFIED",
      claim_event_project_id: prepared.projectId,
      claim_event_task_id: prepared.taskId,
    });
    expect(row.claim_request_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(row.claim_assertion_jti).toMatch(/^jti-[A-Za-z0-9_-]+$/);
    expect(row.event_claim_request_digest).toBe(row.claim_request_digest);
    expect(row.event_claim_assertion_jti).toBe(row.claim_assertion_jti);
    await runInDurableObject(stub, instance => {
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE tenant_directory_registry_operation_outbox SET delivery_state='UNKNOWN', lease_until=NULL, " +
        "next_attempt_at=next_attempt_at+1, updated_at=updated_at+1 WHERE outbox_id=?",
        input.outboxId,
      )).toThrow();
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

  it("moves an expired lease to UNKNOWN and never reclaims without authoritative reconciliation", async () => {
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
    const reclaimNow = first.leaseUntil + 1;
    const secondInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId, claimRequestId: "claim-request-after-expiry", leaseMs: 5_000, nowMs: reclaimNow,
    });
    const second = await runInDurableObject(stub, async instance => {
      const originalNow = Date.now; Date.now = () => reclaimNow;
      try { return await instance.claimRegistryOperationOutbox(secondInput); }
      finally { Date.now = originalNow; }
    });
    expect(second).toMatchObject({
      claimed: false,
      reason: "REGISTRY_OUTBOX_LEASE_EXPIRED_REQUIRES_RECONCILIATION",
      claimGeneration: 1,
    });
    const row = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT delivery_state, claim_request_id, claim_principal, claim_generation, attempt_count, lease_until, last_error_code FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
      secondInput.outboxId,
    ).toArray()[0]);
    expect(row).toMatchObject({
      delivery_state: "UNKNOWN",
      claim_request_id: firstInput.claimRequestId,
      claim_principal: "orchestrator-ledger",
      claim_generation: 1,
      attempt_count: 1,
      lease_until: null,
      last_error_code: "CLAIM_LEASE_EXPIRED_REQUIRES_RECONCILIATION",
    });

    const staleNow = first.leaseUntil + 2;
    const staleReplay = await runInDurableObject(stub, async instance => {
      const originalNow = Date.now; Date.now = () => staleNow;
      try { return await instance.claimRegistryOperationOutbox(firstInput); }
      finally { Date.now = originalNow; }
    });
    expect(staleReplay).toMatchObject({
      claimed: false,
      reason: "REGISTRY_OUTBOX_CLAIM_REQUEST_REUSED",
      claimGeneration: 1,
    });
    const finalState = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT claim_request_id, claim_generation, attempt_count FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        secondInput.outboxId,
      ).toArray()[0],
      events: instance.ctx.storage.sql.exec(
        "SELECT claim_generation, claim_request_id, request_digest, provenance_status FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=? ORDER BY claim_generation",
        secondInput.outboxId,
      ).toArray(),
    }));
    expect(finalState.row).toMatchObject({
      claim_request_id: firstInput.claimRequestId, claim_generation: 1, attempt_count: 1,
    });
    expect(finalState.events).toHaveLength(1);
    expect(Number(finalState.events[0].claim_generation)).toBe(1);
    expect(finalState.events[0].request_digest).toBe(prepared.requestDigest);
    expect(finalState.events[0].provenance_status).toBe("VERIFIED");
  });

  it("fails readiness closed when a LEASED outbox row loses its matching verified claim event", async () => {
    const tenantId = "tenant-registry-v15-missing-claim-event";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId,
      claimRequestId: "claim-request-v15-event-loss",
      leaseMs: 30_000,
    });
    const claimed = await stub.claimRegistryOperationOutbox(claimInput);
    expect(claimed).toMatchObject({ claimed: true, claimGeneration: 1 });
    const ping = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_no_delete");
      sql.exec(
        "DELETE FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?",
        accepted.outboxId,
      );
      return instance.ping();
    });
    expect(ping).toMatchObject({ ok: false, schemaVersion: 15 });
  });

  it("quarantines a PR #631 v14 active lease and preserves its complete source evidence", async () => {
    const tenantId = "tenant-registry-v15-legacy-lease-quarantine";
    const { stub, keyPair } = await prepareDirectory(tenantId);
    const prepared = await makeRegistryPermit({ keyPair, tenantId });
    const accepted = await stub.acceptRegistryOperation({
      permit: prepared.permit,
      operationPayload: prepared.operationPayload,
    });
    const claimInput = await makeRegistryOutboxClaim(prepared, {
      outboxId: accepted.outboxId,
      claimRequestId: "claim-request-v14-631-legacy",
      leaseMs: 30_000,
    });
    const originalClaim = await stub.claimRegistryOperationOutbox(claimInput);
    expect(originalClaim).toMatchObject({ claimed: true, claimGeneration: 1 });
    const source = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      const outbox = sql.exec(
        "SELECT claim_request_id, claim_request_digest, claim_assertion_jti, claim_principal, lease_until " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        accepted.outboxId,
      ).one();
      for (const name of [
        "tenant_directory_registry_claim_migration_evidence_no_update",
        "tenant_directory_registry_claim_migration_evidence_no_delete",
        "tenant_directory_registry_claim_migration_evidence_no_replace",
        "tenant_directory_registry_operation_claim_events_no_update",
        "tenant_directory_registry_operation_claim_events_no_delete",
        "tenant_directory_registry_operation_claim_events_no_replace",
        "tenant_directory_registry_operation_claim_events_insert_guard",
      ]) sql.exec("DROP TRIGGER IF EXISTS " + name);
      sql.exec("DROP INDEX tenant_directory_registry_claim_events_by_jti");
      sql.exec("DROP TABLE tenant_directory_registry_claim_migration_evidence");
      sql.exec("DROP TABLE tenant_directory_registry_operation_claim_events");
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_outbox_update_guard");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_principal");
      sql.exec(
        "CREATE TRIGGER tenant_directory_registry_operation_outbox_update_guard " +
        "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
        "WHEN OLD.outbox_id<>NEW.outbox_id OR OLD.operation_id<>NEW.operation_id OR " +
        "OLD.attempt_number<>NEW.attempt_number OR OLD.tenant_id<>NEW.tenant_id OR " +
        "OLD.environment<>NEW.environment OR OLD.created_at<>NEW.created_at OR " +
        "OLD.next_attempt_at<>NEW.next_attempt_at OR NEW.claim_generation<OLD.claim_generation OR " +
        "NEW.attempt_count<OLD.attempt_count OR NEW.updated_at<OLD.updated_at OR NOT (" +
        "(OLD.delivery_state='READY' AND NEW.delivery_state='LEASED' AND " +
        "NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1 AND " +
        "OLD.lease_until IS NULL AND OLD.claim_request_id IS NULL AND OLD.claim_request_digest IS NULL AND " +
        "OLD.claim_assertion_jti IS NULL AND NEW.claim_request_id IS NOT NULL AND " +
        "NEW.claim_request_digest IS NOT NULL AND NEW.claim_assertion_jti IS NOT NULL AND NEW.lease_until IS NOT NULL AND " +
        "NEW.lease_until>NEW.updated_at) OR " +
        "(OLD.delivery_state='LEASED' AND NEW.delivery_state IN ('ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD') AND " +
        "NEW.claim_generation=OLD.claim_generation AND NEW.attempt_count=OLD.attempt_count AND " +
        "NEW.claim_request_id=OLD.claim_request_id AND NEW.claim_request_digest=OLD.claim_request_digest AND " +
        "NEW.claim_assertion_jti=OLD.claim_assertion_jti AND NEW.lease_until IS NULL)) " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
      );
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_schema_migrations_no_delete");
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=15");
      sql.exec(
        "CREATE TRIGGER tenant_directory_schema_migrations_no_delete BEFORE DELETE ON tenant_directory_schema_migrations " +
        "BEGIN SELECT RAISE(ABORT, 'tenant directory schema migrations are append-only'); END",
      );
      instance.ensureSchema();
      return outbox;
    });
    const migrated = await runInDurableObject(stub, instance => ({
      ping: instance.ping(),
      outbox: instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_request_id, claim_request_digest, claim_assertion_jti, claim_principal, " +
        "claim_generation, attempt_count, lease_until, last_error_code " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        accepted.outboxId,
      ).one(),
      evidence: instance.ctx.storage.sql.exec(
        "SELECT source_shape, source_delivery_state, source_claim_request_id, source_claim_request_digest, " +
        "source_claim_assertion_jti, source_claim_principal, source_lease_until, source_operation_event_id " +
        "FROM tenant_directory_registry_claim_migration_evidence WHERE outbox_id=? AND claim_generation=1",
        accepted.outboxId,
      ).one(),
      claimEvents: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?",
        accepted.outboxId,
      ).one().count),
    }));
    expect(migrated.ping).toMatchObject({ ok: true, schemaVersion: 15 });
    expect(migrated.outbox).toMatchObject({
      delivery_state: "OPERATOR_HOLD",
      claim_request_id: claimInput.claimRequestId,
      claim_request_digest: source.claim_request_digest,
      claim_assertion_jti: source.claim_assertion_jti,
      claim_principal: null,
      claim_generation: 1,
      attempt_count: 1,
      lease_until: null,
      last_error_code: "CLAIM_PROVENANCE_UNVERIFIED",
    });
    expect(migrated.evidence).toMatchObject({
      source_shape: "V14_631",
      source_delivery_state: "LEASED",
      source_claim_request_id: claimInput.claimRequestId,
      source_claim_request_digest: source.claim_request_digest,
      source_claim_assertion_jti: source.claim_assertion_jti,
      source_claim_principal: null,
      source_lease_until: originalClaim.leaseUntil,
    });
    expect(migrated.evidence.source_operation_event_id).toBeTruthy();
    expect(migrated.claimEvents).toBe(0);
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

});
