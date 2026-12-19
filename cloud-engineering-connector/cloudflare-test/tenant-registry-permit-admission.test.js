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


async function installDirectoryOperationReceipt(stub, receipt, reservationProof) {
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY = {
      idFromName: tenantId => tenantId,
      get: () => {
        const directory = {
          getRegistryOperationReceipt: async request => {
            expect(request).toEqual({
              operationId: receipt.operationId,
              tenantId: receipt.tenantId,
              environment: receipt.environment,
              requestDigest: receipt.requestDigest,
            });
            return receipt;
          },
        };
        if (reservationProof !== undefined) {
          directory.getRegistryAdmissionReservation = async request => {
            expect(request).toEqual({
              admissionId: reservationProof.admissionId,
              tenantId: receipt.tenantId,
            });
            return reservationProof;
          };
        }
        return directory;
      },
    };
  });
}

function makeDirectoryReservationProof({
  admissionId = "admission-001",
  tenantId,
  projectId = "project-001",
  taskId = "task-001",
  environment = "staging",
  operationId,
  outboxId = "directory-outbox-001",
  attemptNumber = 1,
  registryOperationDigest = requestDigest,
  registryAcceptanceReceiptDigest = "a".repeat(64),
  registryLinkageDigest = "b".repeat(64),
  reservationAssertionJti = "reservation-jti-001",
  reservationKeyId = "reservation-key-001",
  reservationDigest = "c".repeat(64),
  reservedAt = Date.now(),
} = {}) {
  return {
    found: true,
    valid: true,
    admissionId,
    tenantId,
    projectId,
    taskId,
    environment,
    operationId,
    outboxId,
    attemptNumber,
    registryOperationDigest,
    registryAcceptanceReceiptDigest,
    registryLinkageDigest,
    reservationAssertionJti,
    reservationKeyId,
    reservationDigest,
    reservedAt,
  };
}

async function prepareDirectoryTerminalResolution(stub, {
  tenantId,
  taskId,
  permitJti,
  eventId,
  outboxId,
  reservationProofOverrides = {},
}) {
  await setupTenant(stub, tenantId);
  const admission = await reserve(stub, { tenantId, taskId, permitJti });
  const receipt = await makeLedgerReceipt({ tenantId, taskId });
  const reservationProof = reservationProofOverrides === null
    ? undefined
    : makeDirectoryReservationProof({
      admissionId: receipt.admissionId,
      tenantId,
      projectId: receipt.projectId,
      taskId,
      operationId: admission.operationId,
      outboxId,
      ...reservationProofOverrides,
    });
  await installLedgerReceipt(stub, receipt);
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
    ...(outboxId ? { outboxId } : {}),
    attemptNumber: 1,
    eventId,
    eventRevision: 2,
    sourceLedgerReceiptDigest: receipt.receiptDigest,
  }, reservationProof);
  return { admission, receipt, reservationProof };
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

async function expectPermitResolution(stub, tenantId, expected) {
  const result = await stub.resolvePermitAdmission({
    tenantId,
    operationType: "execution_start",
    schedulerNamespace: "scheduler-default",
    scheduledWindow: "window-001",
  });
  expect(result).toMatchObject({ resolved: false, replayed: false, ...expected });
  expect(await admissionCounts(stub, tenantId)).toMatchObject({
    roots: 1,
    locks: 1,
    resolutionReceipts: 0,
  });
  return result;
}

async function expectPermitScopeHeld(stub, tenantId, reason) {
  return expectPermitResolution(stub, tenantId, { operatorHold: true, reason });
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

  it("keeps the scope locked when Directory namespace lookup throws", async () => {
    const tenantId = "tenant-directory-namespace-lookup-failure";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    await setupTenant(stub, tenantId);
    await reserve(stub, {
      tenantId,
      taskId: "task-directory-namespace-lookup-failure",
      permitJti: "esp-directory-namespace-lookup-failure",
    });
    const receipt = await makeLedgerReceipt({
      tenantId,
      taskId: "task-directory-namespace-lookup-failure",
    });
    await installLedgerReceipt(stub, receipt);
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY = {
        idFromName: () => "directory-id",
        get: () => {
          throw new Error("simulated namespace lookup failure");
        },
      };
    });

    const result = await stub.resolvePermitAdmission({
      tenantId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });

    expect(result).toMatchObject({
      resolved: false,
      replayed: false,
      reason: "DIRECTORY_RECEIPT_UNAVAILABLE",
    });
    expect(await admissionCounts(stub, tenantId)).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
  });

  it("does not release the scope from a Ledger completion while the Directory operation is non-terminal", async () => {
    const tenantId = "tenant-directory-not-terminal";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    await setupTenant(stub, tenantId);
    const admission = await reserve(stub, {
      tenantId,
      taskId: "task-directory-not-terminal",
      permitJti: "esp-directory-not-terminal",
    });
    const ledgerReceipt = await makeLedgerReceipt({ tenantId, taskId: "task-directory-not-terminal" });
    await installLedgerReceipt(stub, ledgerReceipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: false,
      environment: "staging",
      tenantId,
      operationId: admission.operationId,
      requestDigest,
      operationState: "ACCEPTED",
      outboxState: "READY",
      attemptNumber: 1,
      eventId: "directory-acceptance-event-001",
      eventRevision: 1,
    });

    await expectPermitResolution(stub, tenantId, {
      reason: "DIRECTORY_OPERATION_NOT_TERMINAL",
      operationState: "ACCEPTED",
      outboxState: "READY",
    });
  });
  it("does not release the scope when the historical Directory reservation proof is unavailable", async () => {
    const tenantId = "tenant-reservation-proof-missing";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    await prepareDirectoryTerminalResolution(stub, {
      tenantId,
      taskId: "task-reservation-proof-missing",
      permitJti: "esp-reservation-proof-missing",
      eventId: "directory-terminal-without-reservation-proof",
      reservationProofOverrides: null,
    });

    await expectPermitScopeHeld(stub, tenantId, "DIRECTORY_RESERVATION_PROOF_UNAVAILABLE");
  });
  it("holds the scope when the historical Directory reservation proof has substituted Registry linkage", async () => {
    const tenantId = "tenant-reservation-proof-mismatch";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    await prepareDirectoryTerminalResolution(stub, {
      tenantId,
      taskId: "task-reservation-proof-mismatch",
      permitJti: "esp-reservation-proof-mismatch",
      eventId: "directory-terminal-proof-mismatch",
      outboxId: "directory-outbox-proof-mismatch",
      reservationProofOverrides: { registryOperationDigest: "e".repeat(64) },
    });

    await expectPermitScopeHeld(stub, tenantId, "DIRECTORY_RESERVATION_PROOF_INVALID");
  });
  it("holds the scope when a historical Directory reservation proof is replayed across tenants", async () => {
    const tenantId = "tenant-reservation-proof-cross-tenant";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    await prepareDirectoryTerminalResolution(stub, {
      tenantId,
      taskId: "task-reservation-proof-cross-tenant",
      permitJti: "esp-reservation-proof-cross-tenant",
      eventId: "directory-terminal-cross-tenant",
      outboxId: "directory-outbox-cross-tenant",
      reservationProofOverrides: { tenantId: "tenant-attacker" },
    });

    await expectPermitScopeHeld(stub, tenantId, "DIRECTORY_RESERVATION_PROOF_INVALID");
  });
  it("rejects immutable v1 permit-resolution receipts after the v2 proof upgrade", async () => {
    const tenantId = "tenant-permit-legacy-resolution-replay";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    const { admission } = await prepareDirectoryTerminalResolution(stub, {
      tenantId,
      taskId: "task-legacy-resolution-replay",
      permitJti: "esp-legacy-resolution-replay",
      eventId: "directory-terminal-legacy-resolution",
      outboxId: "directory-outbox-legacy-resolution",
    });
    const scope = {
      tenantId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    };
    const first = await stub.resolvePermitAdmission(scope);
    expect(first).toMatchObject({ resolved: true, replayed: false, resolutionEvidenceVersion: 2 });

    // Simulate the exact immutable v1 on-disk representation produced by the
    // pre-upgrade reader: legacy event ID and no v2 reservation-proof fields.
    const legacyEventId = "tr-resolved-" + admission.operationId.slice(3);
    const legacySnapshot = await runInDurableObject(stub, instance => {
      const changeId = "pr-" + admission.operationId.slice(3);
      const stored = instance.ctx.storage.sql.exec(
        "SELECT result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
        changeId,
      ).one();
      const legacy = JSON.parse(stored.result_json);
      delete legacy.resolutionEvidenceVersion;
      delete legacy.reservationProof;
      delete legacy.reservationProofDigest;
      legacy.resolutionEventId = legacyEventId;

      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_events_no_update");
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_change_receipts_no_update");
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_events SET event_id = ? WHERE event_id = ?",
        legacyEventId,
        first.resolutionEventId,
      );
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_change_receipts SET event_id = ?, result_json = ? WHERE change_id = ?",
        legacyEventId,
        JSON.stringify(legacy),
        changeId,
      );
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_registry_events_no_update BEFORE UPDATE ON tenant_registry_events " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
      );
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_registry_change_receipts_no_update BEFORE UPDATE ON tenant_registry_change_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
      );
      const persistedReceipt = instance.ctx.storage.sql.exec(
        "SELECT event_id, result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
        changeId,
      ).one();
      const persistedEvent = instance.ctx.storage.sql.exec(
        "SELECT * FROM tenant_registry_events WHERE event_id = ?",
        legacyEventId,
      ).one();
      return {
        receiptEventId: persistedReceipt.event_id,
        receiptResultJson: persistedReceipt.result_json,
        eventJson: JSON.stringify(persistedEvent),
      };
    });

    let legacyResolutionError;
    try {
      await stub.resolvePermitAdmission(scope);
    } catch (error) {
      legacyResolutionError = error;
    }
    expect(legacyResolutionError).toMatchObject({
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });
    const persistedAfterReplay = await runInDurableObject(stub, instance => {
      const changeId = "pr-" + admission.operationId.slice(3);
      const persistedReceipt = instance.ctx.storage.sql.exec(
        "SELECT event_id, result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
        changeId,
      ).one();
      const persistedEvent = instance.ctx.storage.sql.exec(
        "SELECT * FROM tenant_registry_events WHERE event_id = ?",
        legacyEventId,
      ).one();
      return {
        receiptEventId: persistedReceipt.event_id,
        receiptResultJson: persistedReceipt.result_json,
        eventJson: JSON.stringify(persistedEvent),
      };
    });
    expect(persistedAfterReplay).toEqual(legacySnapshot);
    // The historical bytes remain immutable and the already-released scope is
    // not re-opened or silently relabelled as proof-verified.
    expect(await admissionCounts(stub, tenantId)).toMatchObject({
      roots: 1,
      resolutionReceipts: 1,
      locks: 0,
    });
  });

  it("releases the operation scope only after a Directory terminal receipt bound to the Ledger completion", async () => {
    const tenantId = "tenant-permit-release";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    const { admission, receipt, reservationProof } = await prepareDirectoryTerminalResolution(stub, {
      tenantId,
      taskId: "task-release-001",
      permitJti: "esp-release-001",
      eventId: "directory-terminal-event-002",
      outboxId: "directory-outbox-release",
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
      resolutionEvidenceVersion: 2,
    });
    const expectedReservationProof = {
      admissionId: receipt.admissionId,
      tenantId: "tenant-permit-release",
      projectId: "project-001",
      taskId: "task-release-001",
      environment: "staging",
      operationId: admission.operationId,
      outboxId: "directory-outbox-release",
      attemptNumber: 1,
      registryOperationDigest: requestDigest,
      registryAcceptanceReceiptDigest: "a".repeat(64),
      registryLinkageDigest: "b".repeat(64),
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: "reservation-key-001",
      reservationDigest: "c".repeat(64),
      reservedAt: reservationProof.reservedAt,
    };
    expect(resolved.reservationProof).toEqual(expectedReservationProof);
    expect(resolved.reservationProofDigest).toMatch(/^[a-f0-9]{64}$/);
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

    await runInDurableObject(stub, instance => {
      const stored = instance.ctx.storage.sql.exec(
        "SELECT result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
        "pr-" + resolved.operationId.slice(3),
      ).one();
      const tampered = JSON.parse(stored.result_json);
      // Keep the proof shape valid while substituting a signed-claim identity.
      // Replay must detect this even when every field remains syntactically valid.
      tampered.reservationProof.reservationAssertionJti = "reservation-jti-forged";
      // Simulate storage corruption only inside this isolated test object. Restore
      // the append-only guard immediately; production triggers remain unchanged.
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_change_receipts_no_update");
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_change_receipts SET result_json = ? WHERE change_id = ?",
        JSON.stringify(tampered),
        "pr-" + resolved.operationId.slice(3),
      );
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_registry_change_receipts_no_update BEFORE UPDATE ON tenant_registry_change_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
      );
    });
    let corruptedResolutionError;
    try {
      await stub.resolvePermitAdmission(scope);
    } catch (error) {
      corruptedResolutionError = error;
    }
    expect(corruptedResolutionError).toMatchObject({
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });

    // A structurally valid but incomplete v2 receipt must fail closed as well.
    await runInDurableObject(stub, instance => {
      const stored = instance.ctx.storage.sql.exec(
        "SELECT result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
        "pr-" + resolved.operationId.slice(3),
      ).one();
      const incomplete = JSON.parse(stored.result_json);
      delete incomplete.reservationProof;
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_change_receipts_no_update");
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_change_receipts SET result_json = ? WHERE change_id = ?",
        JSON.stringify(incomplete),
        "pr-" + resolved.operationId.slice(3),
      );
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_registry_change_receipts_no_update BEFORE UPDATE ON tenant_registry_change_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
      );
    });
    let missingProofReplayError;
    try {
      await stub.resolvePermitAdmission(scope);
    } catch (error) {
      missingProofReplayError = error;
    }
    expect(missingProofReplayError).toMatchObject({
      code: "TENANT_REGISTRY_STATE_CORRUPT",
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
  it("replays concurrent identical permit resolutions after the first atomic commit", async () => {
    const tenantId = "tenant-permit-concurrent-resolution";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName(tenantId));
    const { admission, receipt, reservationProof } = await prepareDirectoryTerminalResolution(stub, {
      tenantId,
      taskId: "task-concurrent-resolution",
      permitJti: "esp-concurrent-resolution",
      eventId: "directory-terminal-concurrent-resolution",
      outboxId: "directory-outbox-concurrent-resolution",
    });

    let preflightArrivals = 0;
    let releasePreflightBarrier;
    const preflightBarrier = new Promise(resolve => {
      releasePreflightBarrier = resolve;
    });
    const operationReceipt = {
      found: true,
      valid: true,
      terminal: true,
      environment: "staging",
      tenantId,
      operationId: admission.operationId,
      requestDigest,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      outboxId: "directory-outbox-concurrent-resolution",
      attemptNumber: 1,
      eventId: "directory-terminal-concurrent-resolution",
      eventRevision: 2,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
    };
    await runInDurableObject(stub, instance => {
      instance.beforePermitAdmissionResolutionCommit = async () => {
        preflightArrivals += 1;
        if (preflightArrivals === 2) releasePreflightBarrier();
        await preflightBarrier;
      };
      instance.env.TENANT_DIRECTORY = {
        idFromName: value => value,
        get: () => ({
          getRegistryOperationReceipt: async () => operationReceipt,
          getRegistryAdmissionReservation: async () => reservationProof,
        }),
      };
    });

    const scope = {
      tenantId,
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    };
    const results = await Promise.allSettled([
      stub.resolvePermitAdmission(scope),
      stub.resolvePermitAdmission(scope),
    ]);
    expect(results.every(result => result.status === "fulfilled")).toBe(true);
    expect(preflightArrivals).toBe(2);
    const values = results.map(result => result.value);
    expect(values.filter(result => result.replayed === false)).toHaveLength(1);
    expect(values.filter(result => result.replayed === true)).toHaveLength(1);
    expect(values[0]).toMatchObject({
      resolved: true,
      tenantId,
      operationId: admission.operationId,
      receiptDigest: receipt.receiptDigest,
    });
    expect(values[1]).toMatchObject({
      resolved: true,
      tenantId,
      operationId: admission.operationId,
      receiptDigest: receipt.receiptDigest,
    });
    expect(await admissionCounts(stub, tenantId)).toEqual({
      roots: 1,
      jtis: 1,
      receipts: 1,
      resolutionReceipts: 1,
      locks: 0,
    });
    const resolutionEvents = await runInDurableObject(stub, instance =>
      instance.ctx.storage.sql.exec(
        "SELECT event_id FROM tenant_registry_events WHERE tenant_id = ? AND event_type = 'tenant.permit.admission.resolved'",
        tenantId,
      ).toArray(),
    );
    expect(resolutionEvents).toHaveLength(1);
  });

});
