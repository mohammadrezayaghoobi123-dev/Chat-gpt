import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantRegistryAssertion } from "../identity/tenant-registry-assertion.js";
import { sha256Canonical } from "../orchestrator-protocol.js";

const keys = { registryA: "c".repeat(64) };
const keyPolicy = { activeKid: "registryA", verifyOnlyUntil: {} };
const requestDigest = "d".repeat(64);

async function configure(stub) {
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(keys);
    instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(keyPolicy);
  });
}

async function registerTenant(stub, tenantId) {
  const changeId = "register-" + tenantId;
  const target = {
    changeId,
    lifecycleState: "pending",
    policyVersion: "policy-v1",
    namespaceBindingDigest: requestDigest,
  };
  const assertion = await createTenantRegistryAssertion(keys, "registryA", {
    subject: "tenant-registry-provisioner",
    operation: "registerTenant",
    environment: "staging",
    tenantId,
    target,
    nowMs: Date.now(),
  });
  await stub.registerTenant({
    tenantId,
    changeId,
    policyVersion: target.policyVersion,
    namespaceBindingDigest: requestDigest,
    assertion,
  });
  await runInDurableObject(stub, instance => {
    instance.ctx.storage.sql.exec(
      "UPDATE tenant_registry_tenants SET lifecycle_state = 'active' WHERE tenant_id = ?",
      tenantId,
    );
  });
}

async function setupTenant(stub, tenantId) {
  await configure(stub);
  await registerTenant(stub, tenantId);
}

async function reserve(stub, {
  tenantId,
  projectId = "project-001",
  taskId = "task-001",
  expectedTenantRevision = 1,
  operationType = "execution_start",
  schedulerNamespace = "scheduler-default",
  scheduledWindow = "window-001",
  attemptNumber = 1,
  permitJti = "esp-test-001",
  pauseEpoch = 0,
  policyVersion = "policy-v1",
  permitKeyPolicyRevision = 1,
  requestDigest: digest = requestDigest,
} = {}) {
  const target = {
    expectedTenantRevision,
    projectId,
    taskId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
    attemptNumber,
    permitJti,
    pauseEpoch,
    policyVersion,
    permitKeyPolicyRevision,
    requestDigest: digest,
  };
  const assertion = await createTenantRegistryAssertion(keys, "registryA", {
    subject: "tenant-registry-permit-admitter",
    operation: "reservePermitAdmission",
    environment: "staging",
    tenantId,
    target,
    nowMs: Date.now(),
  });
  return stub.reservePermitAdmission({
    tenantId,
    projectId,
    taskId,
    ...target,
    assertion,
  });
}



async function makeLedgerReceipt({
  taskId = "task-001",
  tenantId = "tenant-permit-001",
  projectId = "project-001",
  state = "COMPLETED",
  terminal = true,
  version = 3,
  updatedAt = 123456,
  admissionId = "admission-001",
  taskDigest = "a".repeat(64),
  grantDigest = "b".repeat(64),
} = {}) {
  const payload = {
    receiptVersion: 1,
    taskId,
    tenantId,
    projectId,
    state,
    version,
    updatedAt,
    admissionId,
    taskDigest,
    grantDigest,
  };
  return {
    found: true,
    valid: true,
    terminal,
    ...payload,
    receiptDigest: await sha256Canonical(payload),
  };
}

async function installLedgerReceipt(stub, receipt) {
  await runInDurableObject(stub, instance => {
    instance.env.ORCHESTRATOR_LEDGER = {
      idFromName: tenantId => tenantId,
      get: () => ({
        getTerminalTaskReceipt: async request => {
          expect(request).toEqual({
            taskId: receipt.taskId,
            tenantId: receipt.tenantId,
            projectId: receipt.projectId,
          });
          return receipt;
        },
      }),
    };
  });
}

async function admissionCounts(stub, tenantId) {
  return runInDurableObject(stub, instance => {
    const row = instance.ctx.storage.sql.exec(
      "SELECT " +
      "(SELECT COUNT(*) FROM tenant_registry_permit_admissions WHERE tenant_id = ?) AS roots, " +
      "(SELECT COUNT(*) FROM tenant_registry_assertion_jtis WHERE tenant_id = ? AND operation = 'reservePermitAdmission') AS jtis, " +
      "(SELECT COUNT(*) FROM tenant_registry_change_receipts WHERE tenant_id = ? AND change_id LIKE 'pa-%') AS receipts, " +
      "(SELECT COUNT(*) FROM tenant_registry_change_receipts WHERE tenant_id = ? AND change_id LIKE 'pr-%') AS resolutionReceipts, " +
      "(SELECT COUNT(*) FROM tenant_registry_operation_scope_locks WHERE tenant_id = ?) AS locks",
      tenantId,
      tenantId,
      tenantId,
      tenantId,
      tenantId,
    ).one();
    return {
      roots: Number(row.roots),
      jtis: Number(row.jtis),
      receipts: Number(row.receipts),
      resolutionReceipts: Number(row.resolutionReceipts),
      locks: Number(row.locks),
    };
  });
}

describe("TenantRegistry permit admission fence", () => {
  it("creates one durable admission root for an active tenant at the expected revision", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-active-admission"));
    await setupTenant(stub, "tenant-permit-001");

    const result = await reserve(stub, { tenantId: "tenant-permit-001" });

    expect(result).toMatchObject({
      accepted: true,
      replayed: false,
      tenantId: "tenant-permit-001",
      projectId: "project-001",
      taskId: "task-001",
      operationType: "execution_start",
      scopeLocked: true,
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
      attemptNumber: 1,
      tenantRevision: 1,
      pauseEpoch: 0,
      policyVersion: "policy-v1",
      permitKeyPolicyRevision: 1,
      requestDigest,
      permitSigningEnabled: false,
      permitIssued: false,
    });
    const roots = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT tenant_id, operation_id, operation_type, scheduler_namespace, scheduled_window, " +
        "task_id, project_id, attempt_number, permit_jti, request_digest, tenant_revision " +
        "FROM tenant_registry_permit_admissions WHERE tenant_id = ?",
        "tenant-permit-001",
      ).toArray(),
    );
    expect(roots).toHaveLength(1);
    expect(result.operationId).toMatch(/^op-[a-f0-9]{64}$/);
    expect(roots[0]).toMatchObject({
      tenant_id: "tenant-permit-001",
      operation_type: "execution_start",
      scheduler_namespace: "scheduler-default",
      scheduled_window: "window-001",
      task_id: "task-001",
      project_id: "project-001",
      attempt_number: 1,
      permit_jti: "esp-test-001",
      request_digest: requestDigest,
      tenant_revision: 1,
    });
  });

  it("rejects new permit admission after the tenant enters suspending", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-suspending-denied"));
    await setupTenant(stub, "tenant-permit-002");
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_tenants SET lifecycle_state = 'suspending', tenant_revision = 2 WHERE tenant_id = ?",
        "tenant-permit-002",
      );
    });

    await expect(reserve(stub, {
      tenantId: "tenant-permit-002",
      expectedTenantRevision: 2,
      permitJti: "esp-test-002",
    })).rejects.toMatchObject({ code: "TENANT_REGISTRY_PERMIT_ADMISSION_CLOSED" });

    expect(await admissionCounts(stub, "tenant-permit-002")).toEqual({
      roots: 0,
      jtis: 0,
      receipts: 0,
      resolutionReceipts: 0,
      locks: 0,
    });
  });

  it("rejects a stale tenant revision without creating an admission root", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-stale-revision"));
    await setupTenant(stub, "tenant-permit-003");

    await expect(reserve(stub, {
      tenantId: "tenant-permit-003",
      expectedTenantRevision: 2,
      permitJti: "esp-test-003",
    })).rejects.toMatchObject({ code: "TENANT_REGISTRY_REVISION_CONFLICT" });

    expect(await admissionCounts(stub, "tenant-permit-003")).toEqual({
      roots: 0,
      jtis: 0,
      receipts: 0,
      resolutionReceipts: 0,
      locks: 0,
    });
  });

  it("returns the original admission root for an exact operation replay and rejects substituted reuse", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-idempotent-replay"));
    await setupTenant(stub, "tenant-permit-004");

    const first = await reserve(stub, { tenantId: "tenant-permit-004" });
    const replay = await reserve(stub, { tenantId: "tenant-permit-004" });
    expect(replay).toMatchObject({
      accepted: true,
      replayed: true,
      operationId: first.operationId,
      scopeLocked: true,
      attemptNumber: first.attemptNumber,
      permitJti: first.permitJti,
      requestDigest: first.requestDigest,
    });

    await expect(reserve(stub, {
      tenantId: "tenant-permit-004",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
      attemptNumber: 1,
      permitJti: "esp-test-substituted",
      requestDigest: "e".repeat(64),
    })).rejects.toMatchObject({ code: "TENANT_REGISTRY_PERMIT_REPLAY_CONFLICT" });
    expect(await admissionCounts(stub, "tenant-permit-004")).toEqual({
      roots: 1,
      jtis: 2,
      receipts: 1,
      resolutionReceipts: 0,
      locks: 1,
    });
  });

  it("holds one unresolved operation per tenant, type, and scheduler namespace across windows", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-scope-fence"));
    await setupTenant(stub, "tenant-permit-scope");

    const first = await reserve(stub, {
      tenantId: "tenant-permit-scope",
      scheduledWindow: "window-001",
      permitJti: "esp-scope-001",
    });
    expect(first.operationId).toMatch(/^op-[a-f0-9]{64}$/);

    await expect(reserve(stub, {
      tenantId: "tenant-permit-scope",
      scheduledWindow: "window-002",
      permitJti: "esp-scope-002",
    })).rejects.toMatchObject({ code: "TENANT_REGISTRY_OPERATION_SCOPE_BUSY" });

    expect(await admissionCounts(stub, "tenant-permit-scope")).toEqual({
      roots: 1,
      jtis: 1,
      receipts: 1,
      resolutionReceipts: 0,
      locks: 1,
    });
  });

  it("serializes permit admission against the active-to-suspending lifecycle fence", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-lifecycle-race"));
    await setupTenant(stub, "tenant-permit-race");

    const permitTarget = {
      expectedTenantRevision: 1,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-race",
      projectId: "project-001",
      taskId: "task-race-001",
      attemptNumber: 1,
      permitJti: "esp-race-001",
      pauseEpoch: 0,
      policyVersion: "policy-v1",
      permitKeyPolicyRevision: 1,
      requestDigest,
    };
    const permitAssertion = await createTenantRegistryAssertion(keys, "registryA", {
      subject: "tenant-registry-permit-admitter",
      operation: "reservePermitAdmission",
      environment: "staging",
      tenantId: "tenant-permit-race",
      target: permitTarget,
      nowMs: Date.now(),
    });
    const transitionTarget = {
      changeId: "suspend-permit-race",
      expectedTenantRevision: 1,
      targetState: "suspending",
      reasonCode: "owner_requested",
    };
    const transitionAssertion = await createTenantRegistryAssertion(keys, "registryA", {
      subject: "tenant-registry-provisioner",
      operation: "transitionTenant",
      environment: "staging",
      tenantId: "tenant-permit-race",
      target: transitionTarget,
      nowMs: Date.now(),
    });

    const [admission, transition] = await Promise.allSettled([
      stub.reservePermitAdmission({
        tenantId: "tenant-permit-race",
        projectId: "project-001",
        taskId: "task-race-001",
        ...permitTarget,
        assertion: permitAssertion,
      }),
      stub.transitionTenant({
        tenantId: "tenant-permit-race",
        ...transitionTarget,
        assertion: transitionAssertion,
      }),
    ]);

    expect(transition.status).toBe("fulfilled");
    expect(await stub.getTenant("tenant-permit-race")).toMatchObject({
      lifecycle_state: "suspending",
      tenant_revision: 2,
    });
    const events = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT event_type, catalog_revision, tenant_revision FROM tenant_registry_events " +
        "WHERE tenant_id = ? ORDER BY created_at, event_id",
        "tenant-permit-race",
      ).toArray(),
    );
    const admissionEvent = events.find(event => event.event_type === "tenant.permit.admission.reserved");
    const transitionEvent = events.find(event => event.event_type === "tenant.lifecycle.transitioned");

    if (admission.status === "fulfilled") {
      expect(admission.value).toMatchObject({
        accepted: true,
        replayed: false,
        tenantRevision: 1,
        permitSigningEnabled: false,
        permitIssued: false,
      });
      expect(admissionEvent).toBeDefined();
      expect(transitionEvent).toBeDefined();
      expect(Number(admissionEvent.catalog_revision)).toBeLessThan(
        Number(transitionEvent.catalog_revision),
      );
    } else {
      expect(admission.reason).toMatchObject({
        code: "TENANT_REGISTRY_PERMIT_ADMISSION_CLOSED",
      });
      expect(admissionEvent).toBeUndefined();
      expect(await admissionCounts(stub, "tenant-permit-race")).toEqual({
        roots: 0,
        jtis: 0,
        receipts: 0,
        resolutionReceipts: 0,
        locks: 0,
      });
    }
  });
});
