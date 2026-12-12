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



function makeCompletionReview(overrides = {}) {
  return {
    reviewRequestId: "review-request-001",
    completionReviewReceiptId: "review-receipt-001",
    reviewOutcome: "SUPPORTED",
    reviewReportDigest: "c".repeat(64),
    reviewerId: "reviewer-001",
    reviewerJti: "review-jti-001",
    reviewerKeyId: "reviewer-key-001",
    reviewerRole: "reviewer",
    reviewerOperation: "submitCompletionReview",
    reviewerIssuedAt: 100,
    reviewerExpiresAt: 145,
    reviewerConsumedAt: 110,
    reviewerAssertionDigest: "d".repeat(64),
    reviewerLeaseGeneration: 1,
    commitSha: "f".repeat(40),
    evidenceDigest: "e".repeat(64),
    policyVersion: "completion-policy-v1",
    provisionalCompletionAuthorized: false,
    provisionalCompletionPolicyVersion: "",
    taskVersionBefore: 2,
    taskVersionAfter: 3,
    reviewReceiptCreatedAt: 123456,
    ...overrides,
  };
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
  admissionJti = "admission-jti-001",
  taskDigest = "a".repeat(64),
  grantDigest = "b".repeat(64),
  completionReview = state === "COMPLETED" ? makeCompletionReview() : null,
} = {}) {
  const payload = {
    receiptVersion: 2,
    taskId,
    tenantId,
    projectId,
    state,
    version,
    updatedAt,
    admissionId,
    admissionJti,
    taskDigest,
    grantDigest,
    completionReview,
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
      idFromName: name => {
        expect(name).toBe("platform-task-admission-global-v1");
        return name;
      },
      get: name => {
        expect(name).toBe("platform-task-admission-global-v1");
        return ({
        getTerminalTaskReceipt: async request => {
          expect(request).toEqual({
            taskId: receipt.taskId,
            tenantId: receipt.tenantId,
            projectId: receipt.projectId,
          });
          return receipt;
        },
      });
      },
    };
  });
}


async function installDirectoryOperationReceipt(stub, receipt) {
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY = {
      idFromName: tenantId => tenantId,
      get: () => ({
        getRegistryOperationReceipt: async request => {
          expect(request).toEqual({
            operationId: receipt.operationId,
            tenantId: receipt.tenantId,
            environment: receipt.environment,
            requestDigest: receipt.requestDigest,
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

async function expectNoAdmission(stub, tenantId) {
  expect(await admissionCounts(stub, tenantId)).toEqual({
    roots: 0,
    jtis: 0,
    receipts: 0,
    resolutionReceipts: 0,
    locks: 0,
  });
}

async function expectPermitScopeHeld(stub, tenantId, reason) {
  const result = await stub.resolvePermitAdmission({
    tenantId,
    operationType: "execution_start",
    schedulerNamespace: "scheduler-default",
    scheduledWindow: "window-001",
  });
  expect(result).toMatchObject({
    resolved: false,
    replayed: false,
    operatorHold: true,
    reason,
  });
  expect(await admissionCounts(stub, tenantId)).toMatchObject({
    roots: 1,
    locks: 1,
    resolutionReceipts: 0,
  });
  return result;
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

  it("returns a canonical digest for the authoritative immutable admission receipt", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-acceptance-receipt"));
    await setupTenant(stub, "tenant-permit-receipt-001");
    const accepted = await reserve(stub, { tenantId: "tenant-permit-receipt-001" });

    const receipt = await stub.getPermitAdmissionAcceptanceReceipt({
      tenantId: "tenant-permit-receipt-001",
      operationId: accepted.operationId,
      requestDigest,
    });
    expect(receipt).toMatchObject({
      found: true,
      valid: true,
      type: "tenant-registry.permit-admission.acceptance",
      admissionId: "pa-" + accepted.operationId.slice(3),
      tenantId: "tenant-permit-receipt-001",
      environment: "staging",
      operationId: accepted.operationId,
      projectId: "project-001",
      taskId: "task-001",
      attemptNumber: 1,
      registryOperationDigest: requestDigest,
    });
    expect(receipt.acceptanceReceiptDigest).toMatch(/^[a-f0-9]{64}$/);

    const replay = await stub.getPermitAdmissionAcceptanceReceipt({
      tenantId: "tenant-permit-receipt-001",
      operationId: accepted.operationId,
      requestDigest,
    });
    expect(replay.acceptanceReceiptDigest).toBe(receipt.acceptanceReceiptDigest);

    const substituted = await stub.getPermitAdmissionAcceptanceReceipt({
      tenantId: "tenant-permit-receipt-001",
      operationId: accepted.operationId,
      requestDigest: "e".repeat(64),
    });
    expect(substituted).toMatchObject({
      found: true,
      valid: false,
      reason: "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID",
    });
    expect(await admissionCounts(stub, "tenant-permit-receipt-001")).toMatchObject({
      roots: 1,
      receipts: 1,
      locks: 1,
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

    await expectNoAdmission(stub, "tenant-permit-002");
  });

  it("rejects a stale tenant revision without creating an admission root", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-stale-revision"));
    await setupTenant(stub, "tenant-permit-003");

    await expect(reserve(stub, {
      tenantId: "tenant-permit-003",
      expectedTenantRevision: 2,
      permitJti: "esp-test-003",
    })).rejects.toMatchObject({ code: "TENANT_REGISTRY_REVISION_CONFLICT" });

    await expectNoAdmission(stub, "tenant-permit-003");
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

  it("does not release the scope from a Ledger completion while the Directory operation is non-terminal", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-directory-not-terminal"));
    await setupTenant(stub, "tenant-directory-not-terminal");
    const admission = await reserve(stub, {
      tenantId: "tenant-directory-not-terminal",
      taskId: "task-directory-not-terminal",
      permitJti: "esp-directory-not-terminal",
    });
    const ledgerReceipt = await makeLedgerReceipt({
      tenantId: "tenant-directory-not-terminal",
      taskId: "task-directory-not-terminal",
    });
    await installLedgerReceipt(stub, ledgerReceipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: false,
      environment: "staging",
      tenantId: "tenant-directory-not-terminal",
      operationId: admission.operationId,
      requestDigest,
      operationState: "ACCEPTED",
      outboxState: "READY",
      attemptNumber: 1,
      eventId: "directory-acceptance-event-001",
      eventRevision: 1,
    });

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-directory-not-terminal",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });

    expect(result).toMatchObject({
      resolved: false,
      replayed: false,
      reason: "DIRECTORY_OPERATION_NOT_TERMINAL",
      operationState: "ACCEPTED",
      outboxState: "READY",
    });
    expect(await admissionCounts(stub, "tenant-directory-not-terminal")).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
  });

  it("releases the operation scope only after a Directory terminal receipt bound to the Ledger completion", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-scope-release"));
    await setupTenant(stub, "tenant-permit-release");
    const admission = await reserve(stub, {
      tenantId: "tenant-permit-release",
      taskId: "task-release-001",
      permitJti: "esp-release-001",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-permit-release",
      projectId: "project-001",
      taskId: "task-release-001",
    });
    await installLedgerReceipt(stub, receipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: true,
      environment: "staging",
      tenantId: "tenant-permit-release",
      operationId: admission.operationId,
      requestDigest,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      attemptNumber: 1,
      eventId: "directory-terminal-event-002",
      eventRevision: 2,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
    });

    const scope = {
      tenantId: "tenant-permit-release",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    };
    const resolved = await stub.resolvePermitAdmission(scope);
    expect(resolved).toMatchObject({
      resolved: true,
      replayed: false,
      tenantId: "tenant-permit-release",
      taskId: "task-release-001",
      projectId: "project-001",
      terminalState: "COMPLETED",
      receiptDigest: receipt.receiptDigest,
    });
    expect(await admissionCounts(stub, "tenant-permit-release")).toEqual({
      roots: 1,
      jtis: 1,
      receipts: 1,
      resolutionReceipts: 1,
      locks: 0,
    });

    const replay = await stub.resolvePermitAdmission(scope);
    expect(replay).toMatchObject({ resolved: true, replayed: true });

    const nextWindow = await reserve(stub, {
      tenantId: "tenant-permit-release",
      scheduledWindow: "window-002",
      taskId: "task-release-002",
      permitJti: "esp-release-002",
    });
    expect(nextWindow).toMatchObject({ accepted: true, replayed: false, scopeLocked: true });
    expect(await admissionCounts(stub, "tenant-permit-release")).toEqual({
      roots: 2,
      jtis: 2,
      receipts: 2,
      resolutionReceipts: 1,
      locks: 1,
    });

    const firstWindowReplay = await reserve(stub, {
      tenantId: "tenant-permit-release",
      scheduledWindow: "window-001",
      taskId: "task-release-001",
      permitJti: "esp-release-001",
    });
    expect(firstWindowReplay).toMatchObject({
      accepted: true,
      replayed: true,
      operationId: resolved.operationId,
      scopeLocked: false,
    });

    const firstWindowResolutionReplay = await stub.resolvePermitAdmission(scope);
    expect(firstWindowResolutionReplay).toMatchObject({
      resolved: true,
      replayed: true,
      operationId: resolved.operationId,
    });
    expect(await admissionCounts(stub, "tenant-permit-release")).toEqual({
      roots: 2,
      jtis: 3,
      receipts: 2,
      resolutionReceipts: 1,
      locks: 1,
    });
  });

  it("holds the scope when a Directory terminal receipt is bound to a different Ledger digest", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-directory-digest-mismatch"));
    await setupTenant(stub, "tenant-directory-digest-mismatch");
    const admission = await reserve(stub, {
      tenantId: "tenant-directory-digest-mismatch",
      taskId: "task-directory-digest-mismatch",
      permitJti: "esp-directory-digest-mismatch",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-directory-digest-mismatch",
      taskId: "task-directory-digest-mismatch",
    });
    await installLedgerReceipt(stub, receipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: true,
      environment: "staging",
      tenantId: "tenant-directory-digest-mismatch",
      operationId: admission.operationId,
      requestDigest,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      attemptNumber: 1,
      eventId: "directory-terminal-event-mismatch",
      eventRevision: 2,
      sourceLedgerReceiptDigest: "e".repeat(64),
    });

    await expectPermitScopeHeld(stub, "tenant-directory-digest-mismatch", "DIRECTORY_RECEIPT_INVALID");
  });

  it("keeps the scope locked for terminal task states without a no-effect proof", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-scope-operator-hold"));
    await setupTenant(stub, "tenant-permit-hold");
    await reserve(stub, {
      tenantId: "tenant-permit-hold",
      taskId: "task-hold-001",
      permitJti: "esp-hold-001",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-permit-hold",
      taskId: "task-hold-001",
      state: "FAILED",
      terminal: true,
    });
    await installLedgerReceipt(stub, receipt);

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-permit-hold",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });
    expect(result).toMatchObject({
      resolved: false,
      operatorHold: true,
      reason: "TERMINAL_TASK_REQUIRES_ADJUDICATION",
      state: "FAILED",
    });
    expect(await admissionCounts(stub, "tenant-permit-hold")).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
    await expect(reserve(stub, {
      tenantId: "tenant-permit-hold",
      scheduledWindow: "window-002",
      taskId: "task-hold-002",
      permitJti: "esp-hold-002",
    })).rejects.toMatchObject({ code: "TENANT_REGISTRY_OPERATION_SCOPE_BUSY" });
  });

  it("does not release the scope for a non-terminal Ledger task", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-scope-pending"));
    await setupTenant(stub, "tenant-permit-pending");
    await reserve(stub, {
      tenantId: "tenant-permit-pending",
      taskId: "task-pending-001",
      permitJti: "esp-pending-001",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-permit-pending",
      taskId: "task-pending-001",
      state: "RUNNING",
      terminal: false,
    });
    await installLedgerReceipt(stub, receipt);

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-permit-pending",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });
    expect(result).toMatchObject({
      resolved: false,
      reason: "TASK_NOT_TERMINAL",
      state: "RUNNING",
    });
    expect(await admissionCounts(stub, "tenant-permit-pending")).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
  });

  it("rejects a Ledger receipt with a substituted digest without releasing the scope", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-scope-forged-receipt"));
    await setupTenant(stub, "tenant-permit-forged");
    await reserve(stub, {
      tenantId: "tenant-permit-forged",
      taskId: "task-forged-001",
      permitJti: "esp-forged-001",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-permit-forged",
      taskId: "task-forged-001",
    });
    await installLedgerReceipt(stub, { ...receipt, receiptDigest: "0".repeat(64) });

    await expectPermitScopeHeld(stub, "tenant-permit-forged", "LEDGER_RECEIPT_INVALID");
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

  it("accepts the Ledger v2 completion-review receipt contract before checking Directory terminality", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-ledger-v2-contract"));
    await setupTenant(stub, "tenant-ledger-v2-contract");
    const admission = await reserve(stub, {
      tenantId: "tenant-ledger-v2-contract",
      taskId: "task-ledger-v2-contract",
      permitJti: "esp-ledger-v2-contract",
    });
    const completionReview = makeCompletionReview({
      reviewRequestId: "review-request-v2",
      completionReviewReceiptId: "review-receipt-v2",
      reviewReportDigest: "a".repeat(64),
      reviewerId: "reviewer-v2",
      reviewerJti: "review-jti-v2",
      reviewerKeyId: "reviewer-key-v2",
      reviewerAssertionDigest: "c".repeat(64),
    });
    const payload = {
      receiptVersion: 2,
      taskId: "task-ledger-v2-contract",
      tenantId: "tenant-ledger-v2-contract",
      projectId: "project-001",
      state: "COMPLETED",
      version: 3,
      updatedAt: 123456,
      admissionId: "admission-v2",
      admissionJti: "admission-jti-v2",
      taskDigest: "a".repeat(64),
      grantDigest: "b".repeat(64),
      completionReview,
    };
    const receipt = {
      found: true,
      valid: true,
      terminal: true,
      ...payload,
      receiptDigest: await sha256Canonical(payload),
    };
    await installLedgerReceipt(stub, receipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: false,
      environment: "staging",
      tenantId: "tenant-ledger-v2-contract",
      operationId: admission.operationId,
      requestDigest,
      operationState: "ACCEPTED",
      outboxState: "READY",
      attemptNumber: 1,
      eventId: "directory-v2-acceptance-event",
      eventRevision: 1,
      sourceLedgerReceiptDigest: null,
    });

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-ledger-v2-contract",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });
    expect(result).toMatchObject({
      resolved: false,
      replayed: false,
      reason: "DIRECTORY_OPERATION_NOT_TERMINAL",
      operationState: "ACCEPTED",
      outboxState: "READY",
    });
    expect(await admissionCounts(stub, "tenant-ledger-v2-contract")).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
  });

  it("enumerates only immutable unresolved permit-admission roots with stable bounded pagination", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("pending-discovery-pagination"));
    const tenantId = "tenant-pending-discovery";
    await setupTenant(stub, tenantId);
    const first = await reserve(stub, {
      tenantId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-discovery-a",
      scheduledWindow: "window-discovery-a",
      taskId: "task-discovery-a",
      permitJti: "esp-discovery-a",
    });
    const second = await reserve(stub, {
      tenantId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-discovery-b",
      scheduledWindow: "window-discovery-b",
      taskId: "task-discovery-b",
      permitJti: "esp-discovery-b",
    });

    const firstPage = await stub.listPendingPermitAdmissions({ limit: 1 });
    expect(firstPage).toMatchObject({
      found: true,
      environment: "staging",
      admissions: [{ tenantId, environment: "staging" }],
    });
    expect(firstPage.admissions).toHaveLength(1);
    expect(firstPage.nextCursor).toMatchObject({
      createdAt: expect.any(Number),
      operationId: firstPage.admissions[0].operationId,
    });

    const secondPage = await stub.listPendingPermitAdmissions({
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage).toMatchObject({
      found: true,
      environment: "staging",
      admissions: [{ tenantId, environment: "staging" }],
      nextCursor: null,
    });
    expect(secondPage.admissions).toHaveLength(1);
    expect(new Set([
      firstPage.admissions[0].operationId,
      secondPage.admissions[0].operationId,
    ])).toEqual(new Set([first.operationId, second.operationId]));

    for (const candidate of [...firstPage.admissions, ...secondPage.admissions]) {
      expect(candidate).toMatchObject({
        projectId: "project-001",
        taskId: expect.stringMatching(/^task-discovery-/),
        attemptNumber: 1,
        requestDigest,
        admissionId: "pa-" + candidate.operationId.slice(3),
      });
      const acceptance = await stub.getPermitAdmissionAcceptanceReceipt({
        tenantId,
        operationId: candidate.operationId,
        requestDigest,
      });
      expect(acceptance).toMatchObject({
        found: true,
        valid: true,
        acceptanceReceiptDigest: candidate.acceptanceReceiptDigest,
      });
    }
  });


  it("filters pending admission discovery by exact tenant, project and task scope", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("pending-discovery-task-scope"));
    const tenantId = "tenant-pending-discovery-scope";
    await setupTenant(stub, tenantId);
    await reserve(stub, {
      tenantId, operationType: "execution_start",
      schedulerNamespace: "scheduler-discovery-scope-a",
      scheduledWindow: "window-discovery-scope-a",
      taskId: "task-discovery-scope-a",
      permitJti: "esp-discovery-scope-a",
    });
    await reserve(stub, {
      tenantId, operationType: "execution_start",
      schedulerNamespace: "scheduler-discovery-scope-b",
      scheduledWindow: "window-discovery-scope-b",
      taskId: "task-discovery-scope-b",
      permitJti: "esp-discovery-scope-b",
    });

    const selected = await stub.listPendingPermitAdmissions({
      limit: 10,
      taskScope: {
        tenantId,
        projectId: "project-001",
        taskId: "task-discovery-scope-b",
      },
    });
    expect(selected).toMatchObject({
      found: true,
      environment: "staging",
      admissions: [{ tenantId, projectId: "project-001", taskId: "task-discovery-scope-b" }],
      nextCursor: null,
    });
    expect(selected.admissions).toHaveLength(1);
    expect(selected.admissions[0].admissionId).toBe("pa-" + selected.admissions[0].operationId.slice(3));
  });

  it("rejects malformed discovery limits, cursors and unknown request fields", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("pending-discovery-invalid"));
    for (const input of [
      { limit: 0 },
      { limit: 101 },
      { limit: 1, cursor: { createdAt: 1, operationId: "not-an-operation" } },
      { limit: 1, taskScope: { tenantId: "tenant-only" } },
      { limit: 1, taskScope: { tenantId: "tenant-a", projectId: "project-a", taskId: "task-a", admissionId: "pa-forged" } },
      { limit: 1, taskScope: { tenantId: "tenant-a", projectId: "project-a", taskId: "t".repeat(129) } },
      { limit: 1, includeResolved: true },
    ]) {
      await expect(stub.listPendingPermitAdmissions(input)).resolves.toMatchObject({
        found: false,
        valid: false,
        reason: "INVALID_DISCOVERY_REQUEST",
      });
    }
  });


  it("omits a resolved admission only after its authoritative completion receipt releases the Scope Lock", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("pending-discovery-resolved"));
    const tenantId = "tenant-pending-discovery-resolved";
    const operationType = "execution_start";
    const schedulerNamespace = "scheduler-discovery-resolved";
    const scheduledWindow = "window-discovery-resolved";
    const taskId = "task-discovery-resolved";
    await setupTenant(stub, tenantId);
    const admission = await reserve(stub, {
      tenantId, operationType, schedulerNamespace, scheduledWindow,
      taskId, permitJti: "esp-discovery-resolved",
    });
    const ledgerReceipt = await makeLedgerReceipt({
      tenantId, taskId, projectId: "project-001",
    });
    await installLedgerReceipt(stub, ledgerReceipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: true,
      environment: "staging",
      tenantId,
      operationId: admission.operationId,
      requestDigest,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      attemptNumber: 1,
      eventId: "directory-terminal-discovery-resolved",
      eventRevision: 2,
      sourceLedgerReceiptDigest: ledgerReceipt.receiptDigest,
    });
    const resolved = await stub.resolvePermitAdmission({
      tenantId, operationType, schedulerNamespace, scheduledWindow,
    });
    expect(resolved).toMatchObject({ resolved: true, replayed: false });

    const page = await stub.listPendingPermitAdmissions({ limit: 100 });
    expect(page.admissions.some(candidate => candidate.operationId === admission.operationId)).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

});


describe("TenantRegistry Task-scope admission seal", () => {
  it("persists an unbound seal and rejects a late permit root for the same Task scope", async () => {
    const tenantId = "tenant-task-seal-late-root";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("tenant-registry-task-seal-late-root"));
    await setupTenant(stub, tenantId);

    const sealed = await stub.sealTaskScope({
      tenantId,
      projectId: "project-001",
      taskId: "task-001",
    });
    expect(sealed).toMatchObject({
      found: true,
      valid: true,
      state: "UNBOUND_SEALED",
      tenantId,
      projectId: "project-001",
      taskId: "task-001",
      replayed: false,
    });

    await expect(reserve(stub, { tenantId })).rejects.toMatchObject({
      code: "TENANT_REGISTRY_TASK_SCOPE_ALREADY_SEALED",
    });

    const replay = await stub.sealTaskScope({
      tenantId,
      projectId: "project-001",
      taskId: "task-001",
    });
    expect(replay).toMatchObject({
      found: true,
      valid: true,
      state: "UNBOUND_SEALED",
      replayed: true,
    });

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(() => sql.exec(
        "UPDATE tenant_registry_task_scope_seals SET seal_state='REGISTRY_BOUND' WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, "project-001", "task-001",
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_registry_task_scope_seals WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, "project-001", "task-001",
      )).toThrow();
    });
  });

  it("seals an existing admission root as Registry-bound instead of downgrading it to unbound", async () => {
    const tenantId = "tenant-task-seal-bound-root";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("tenant-registry-task-seal-bound-root"));
    await setupTenant(stub, tenantId);
    const reservation = await reserve(stub, { tenantId });
    const sealed = await stub.sealTaskScope({
      tenantId,
      projectId: "project-001",
      taskId: "task-001",
    });
    expect(sealed).toMatchObject({
      found: true,
      valid: true,
      state: "REGISTRY_BOUND",
      tenantId,
      projectId: "project-001",
      taskId: "task-001",
      operationId: reservation.operationId,
      requestDigest,
      replayed: false,
    });
  });

  it("linearizes a concurrent permit-root insert and Task-scope seal without allowing a late root", async () => {
    const tenantId = "tenant-task-seal-concurrent";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("tenant-registry-task-seal-concurrent"));
    await setupTenant(stub, tenantId);

    const [reservationResult, sealResult] = await Promise.allSettled([
      reserve(stub, { tenantId }),
      stub.sealTaskScope({ tenantId, projectId: "project-001", taskId: "task-001" }),
    ]);
    expect(sealResult.status).toBe("fulfilled");
    const seal = sealResult.value;
    expect(seal.valid).toBe(true);
    expect(seal.found).toBe(true);

    if (reservationResult.status === "fulfilled") {
      expect(seal.state).toBe("REGISTRY_BOUND");
      expect(seal.operationId).toBe(reservationResult.value.operationId);
      expect(seal.requestDigest).toBe(requestDigest);
    } else {
      expect(seal.state).toBe("UNBOUND_SEALED");
      expect(reservationResult.reason).toMatchObject({
        code: "TENANT_REGISTRY_TASK_SCOPE_ALREADY_SEALED",
      });
    }

    const stored = await runInDurableObject(stub, instance => ({
      seals: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_task_scope_seals WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, "project-001", "task-001",
      ).one().count),
      roots: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_permit_admissions WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, "project-001", "task-001",
      ).one().count),
    }));
    expect(stored.seals).toBe(1);
    expect(stored.roots).toBe(seal.state === "REGISTRY_BOUND" ? 1 : 0);
  });
});
