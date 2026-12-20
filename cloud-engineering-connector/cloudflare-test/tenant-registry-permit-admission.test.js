import { env } from "cloudflare:workers";
import { registryTerminalReceiptPayload } from "./registry-terminal-receipt-test-helpers.js";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantRegistryAssertion } from "../identity/tenant-registry-assertion.js";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";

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

let reservationSignerPromise;
async function getReservationSigner() {
  reservationSignerPromise ??= crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  ).then(async pair => {
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return {
      privateJwk: {
        crv: privateJwk.crv,
        d: privateJwk.d,
        ext: true,
        key_ops: ["sign"],
        kty: privateJwk.kty,
        x: privateJwk.x,
      },
      publicJwk: {
        crv: publicJwk.crv,
        ext: true,
        key_ops: ["verify"],
        kty: publicJwk.kty,
        x: publicJwk.x,
      },
    };
  });
  return reservationSignerPromise;
}

async function installLedgerReceipt(stub, receipt) {
  const signer = await getReservationSigner();
  await runInDurableObject(stub, async instance => {
    const root = instance.ctx.storage.sql.exec(
      "SELECT * FROM tenant_registry_permit_admissions WHERE tenant_id = ? AND task_id = ? AND project_id = ?",
      receipt.tenantId, receipt.taskId, receipt.projectId,
    ).toArray()[0];
    expect(root).toBeTruthy();
    const reservedAt = Date.now();
    const claimLeaseUntil = reservedAt + 120_000;
    const linkage = {
      admissionId: receipt.admissionId,
      attemptNumber: Number(root.attempt_number),
      claimAssertionJti: "claim-jti-001",
      claimGeneration: 1,
      claimLeaseUntil,
      claimPrincipal: "orchestrator-ledger",
      claimRequestId: "claim-request-001",
      environment: root.environment,
      linkageVersion: 1,
      operationId: root.operation_id,
      outboxId: "outbox-001",
      projectId: root.project_id,
      registryAcceptanceReceiptDigest: "c".repeat(64),
      registryOperationDigest: root.request_digest,
      taskId: root.task_id,
      tenantId: root.tenant_id,
    };
    const registryLinkageDigest = await sha256Canonical(linkage);
    const nowSeconds = Math.floor(reservedAt / 1000);
    const reservationAssertion = await createRegistryAdmissionReservationAssertion(
      signer.privateJwk,
      "reservationA",
      {
        admissionId: linkage.admissionId,
        aud: "tenant-directory",
        claimAssertionJti: linkage.claimAssertionJti,
        claimGeneration: linkage.claimGeneration,
        claimLeaseUntil: linkage.claimLeaseUntil,
        claimPrincipal: linkage.claimPrincipal,
        claimRequestId: linkage.claimRequestId,
        exp: nowSeconds + 30,
        iat: nowSeconds,
        iss: "platform-admission-directory-signer",
        jti: "reservation-jti-001",
        operation: "reserveRegistryAdmission",
        operationId: linkage.operationId,
        outboxId: linkage.outboxId,
        projectId: linkage.projectId,
        registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
        registryLinkageDigest,
        registryOperationDigest: linkage.registryOperationDigest,
        sub: "service:platform-admission-directory-signer",
        taskId: linkage.taskId,
        tenantId: linkage.tenantId,
        attemptNumber: linkage.attemptNumber,
        environment: linkage.environment,
        v: 1,
      },
    );
    const assertionDigestBytes = await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(reservationAssertion),
    );
    const reservationAssertionDigest = Array.from(new Uint8Array(assertionDigestBytes), byte =>
      byte.toString(16).padStart(2, "0")).join("");
    const registryAdmissionProof = {
      ...linkage,
      registryLinkageDigest,
      reservationAssertion,
      reservationAssertionDigest,
      reservationAssertionJti: "reservation-jti-001",
      reservationKeyId: "reservationA",
      reservedAt,
    };
    const payload = registryTerminalReceiptPayload(receipt, { receiptVersion: 3, registryAdmissionProof });
    Object.assign(receipt, payload, {
      registryAdmissionProof,
      receiptDigest: await sha256Canonical(payload),
    });
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_PUBLIC_KEYS = JSON.stringify({
      reservationA: {
        crv: signer.publicJwk.crv,
        ext: true,
        key_ops: ["verify"],
        kty: signer.publicJwk.kty,
        x: signer.publicJwk.x,
      },
    });
    instance.env.TENANT_DIRECTORY_REGISTRY_ADMISSION_RESERVATION_KEY_STATUS = JSON.stringify({
      reservationA: { status: "active" },
    });
    instance.env.ORCHESTRATOR_LEDGER = {
      idFromName: name => {
        expect(name).toBe("platform-task-admission-global-v1");
        return name;
      },
      get: name => {
        expect(name).toBe("platform-task-admission-global-v1");
        return {
          getHistoricalRegistryAdmissionProof: async request => {
            expect(request).toEqual({
              taskId: receipt.taskId,
              tenantId: receipt.tenantId,
              projectId: receipt.projectId,
            });
            return receipt;
          },
        };
      },
    };
  });
}


async function installDirectoryOperationReceipt(stub, receipt, {
  publicKeys = null,
  keyStatus = null,
} = {}) {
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
    if (publicKeys) instance.env.REGISTRY_TERMINAL_ATTESTOR_PUBLIC_KEYS = JSON.stringify(publicKeys);
    if (keyStatus) instance.env.REGISTRY_TERMINAL_ATTESTOR_KEY_STATUS = JSON.stringify(keyStatus);
  });
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function makeTerminalAttestation(receipt, admission, {
  directoryAcceptanceEventId = "directory-acceptance-event-001",
  directoryAcceptanceDigest = receipt.registryAdmissionProof.registryAcceptanceReceiptDigest,
} = {}) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const claims = {
    admissionId: receipt.admissionId,
    attemptNumber: receipt.registryAdmissionProof.attemptNumber,
    aud: "tenant-directory-and-registry",
    directoryAcceptanceDigest,
    directoryAcceptanceEventId,
    environment: "staging",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    iss: "master-brain-registry-terminal-attestor",
    jti: "terminal-attestor-" + crypto.randomUUID(),
    ledgerReceiptDigest: receipt.receiptDigest,
    operation: "attestRegistryTerminalization",
    operationId: admission.operationId,
    outboxId: receipt.registryAdmissionProof.outboxId,
    projectId: receipt.projectId,
    registryLinkageDigest: receipt.registryAdmissionProof.registryLinkageDigest,
    terminalState: "COMPLETED",
    sub: "service:registry-terminal-attestor",
    taskId: receipt.taskId,
    tenantId: receipt.tenantId,
    v: 1,
  };
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "rta1.terminalA." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(signingInput),
  ));
  const assertion = signingInput + "." + encodeBase64Url(signature);
  const digest = await sha256Canonical({ assertion });
  const publicKeys = {
    terminalA: {
      crv: publicJwk.crv,
      ext: true,
      key_ops: ["verify"],
      kty: publicJwk.kty,
      x: publicJwk.x,
    },
  };
  return {
    assertion,
    digest,
    directoryAcceptanceDigest,
    directoryAcceptanceEventId,
    publicKeys,
    keyStatus: { terminalA: { status: "active" } },
  };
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

  it("rejects a Directory terminal receipt that lacks an independent Attestor signature", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-terminal-attestor-required"));
    await setupTenant(stub, "tenant-terminal-attestor-required");
    const admission = await reserve(stub, {
      tenantId: "tenant-terminal-attestor-required",
      taskId: "task-terminal-attestor-required",
      permitJti: "esp-terminal-attestor-required",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-terminal-attestor-required",
      projectId: "project-001",
      taskId: "task-terminal-attestor-required",
    });
    await installLedgerReceipt(stub, receipt);
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: true,
      environment: "staging",
      tenantId: "tenant-terminal-attestor-required",
      operationId: admission.operationId,
      requestDigest,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      attemptNumber: 1,
      eventId: "directory-terminal-event-without-attestor",
      eventRevision: 2,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
    });

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-terminal-attestor-required",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });

    expect(result).toMatchObject({
      resolved: false,
      replayed: false,
      operatorHold: true,
      reason: "DIRECTORY_TERMINAL_ATTESTATION_MISSING",
    });
    expect(await admissionCounts(stub, "tenant-terminal-attestor-required")).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
  });

  it("obtains an independent Attestor assertion and records Directory ACK before resolving", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-attestor-directory-ack"));
    await setupTenant(stub, "tenant-attestor-directory-ack");
    const admission = await reserve(stub, {
      tenantId: "tenant-attestor-directory-ack",
      taskId: "task-attestor-directory-ack",
      permitJti: "esp-attestor-directory-ack",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-attestor-directory-ack",
      projectId: "project-001",
      taskId: "task-attestor-directory-ack",
    });
    await installLedgerReceipt(stub, receipt);
    const attestation = await makeTerminalAttestation(receipt, admission);
    const acceptanceReceipt = {
      found: true,
      valid: true,
      terminal: false,
      environment: "staging",
      tenantId: "tenant-attestor-directory-ack",
      projectId: "project-001",
      taskId: "task-attestor-directory-ack",
      operationId: admission.operationId,
      requestDigest,
      operationState: "ACCEPTED",
      outboxState: "LEASED",
      attemptNumber: 1,
      outboxId: receipt.registryAdmissionProof.outboxId,
      eventId: attestation.directoryAcceptanceEventId,
      eventRevision: 1,
      sourceLedgerReceiptDigest: null,
    };
    const terminalReceipt = {
      ...acceptanceReceipt,
      terminal: true,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      eventId: "directory-terminal-event-002",
      eventRevision: 2,
      acceptanceEventId: attestation.directoryAcceptanceEventId,
      directoryAcceptanceDigest: attestation.directoryAcceptanceDigest,
      admissionId: receipt.admissionId,
      registryLinkageDigest: receipt.registryAdmissionProof.registryLinkageDigest,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
      terminalAttestation: attestation.assertion,
      terminalAttestationDigest: attestation.digest,
    };
    let attestorCalls = 0;
    let directoryAckCalls = 0;
    let directoryReads = 0;
    let acknowledged = false;

    await runInDurableObject(stub, instance => {
      instance.env.REGISTRY_TERMINAL_ATTESTOR_SERVICE_TOKEN = "test-attestor-service-token";
      instance.env.REGISTRY_TERMINAL_ATTESTOR_PUBLIC_KEYS = JSON.stringify(attestation.publicKeys);
      instance.env.REGISTRY_TERMINAL_ATTESTOR_KEY_STATUS = JSON.stringify(attestation.keyStatus);
      instance.env.REGISTRY_TERMINAL_ATTESTOR = {
        fetch: async request => {
          attestorCalls += 1;
          expect(request.method).toBe("POST");
          expect(request.headers.get("authorization")).toBe("Bearer test-attestor-service-token");
          expect(await request.json()).toEqual({
            tenantId: "tenant-attestor-directory-ack",
            projectId: "project-001",
            taskId: "task-attestor-directory-ack",
          });
          return new Response(JSON.stringify({
            found: true,
            valid: true,
            assertion: attestation.assertion,
            assertionDigest: attestation.digest,
          }), { status: 200, headers: { "content-type": "application/json" } });
        },
      };
      instance.env.TENANT_DIRECTORY = {
        idFromName: tenantId => tenantId,
        get: () => ({
          getRegistryOperationReceipt: async request => {
            directoryReads += 1;
            expect(request).toEqual({
              operationId: admission.operationId,
              tenantId: "tenant-attestor-directory-ack",
              environment: "staging",
              requestDigest,
            });
            return acknowledged ? terminalReceipt : acceptanceReceipt;
          },
          recordRegistryTerminalAcknowledgement: async request => {
            directoryAckCalls += 1;
            expect(request).toEqual({
              tenantId: "tenant-attestor-directory-ack",
              operationId: admission.operationId,
              environment: "staging",
              requestDigest,
              attestation: attestation.assertion,
            });
            acknowledged = true;
            return { found: true, valid: true, terminal: true, terminalAttestationDigest: attestation.digest };
          },
        }),
      };
    });

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-attestor-directory-ack",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });

    expect(result).toMatchObject({
      resolved: true,
      replayed: false,
      tenantId: "tenant-attestor-directory-ack",
      taskId: "task-attestor-directory-ack",
      terminalState: "COMPLETED",
      receiptDigest: receipt.receiptDigest,
    });
    expect(attestorCalls).toBe(1);
    expect(directoryAckCalls).toBe(1);
    expect(directoryReads).toBe(2);
    expect(await admissionCounts(stub, "tenant-attestor-directory-ack")).toMatchObject({
      roots: 1,
      locks: 0,
      resolutionReceipts: 1,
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
    const attestation = await makeTerminalAttestation(receipt, admission);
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
      acceptanceEventId: attestation.directoryAcceptanceEventId,
      directoryAcceptanceDigest: attestation.directoryAcceptanceDigest,
      outboxId: receipt.registryAdmissionProof.outboxId,
      admissionId: receipt.admissionId,
      registryLinkageDigest: receipt.registryAdmissionProof.registryLinkageDigest,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
      terminalAttestation: attestation.assertion,
      terminalAttestationDigest: attestation.digest,
    }, { publicKeys: attestation.publicKeys, keyStatus: attestation.keyStatus });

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

  it("rejects a tampered independent terminal Attestor signature", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-terminal-attestor-tampered"));
    await setupTenant(stub, "tenant-terminal-attestor-tampered");
    const admission = await reserve(stub, {
      tenantId: "tenant-terminal-attestor-tampered",
      taskId: "task-terminal-attestor-tampered",
      permitJti: "esp-terminal-attestor-tampered",
    });
    const receipt = await makeLedgerReceipt({
      tenantId: "tenant-terminal-attestor-tampered",
      projectId: "project-001",
      taskId: "task-terminal-attestor-tampered",
    });
    await installLedgerReceipt(stub, receipt);
    const attestation = await makeTerminalAttestation(receipt, admission);
    const parts = attestation.assertion.split(".");
    const signature = parts[3];
    parts[3] = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    const assertion = parts.join(".");
    const terminalAttestationDigest = await sha256Canonical({ assertion });
    await installDirectoryOperationReceipt(stub, {
      found: true,
      valid: true,
      terminal: true,
      environment: "staging",
      tenantId: "tenant-terminal-attestor-tampered",
      operationId: admission.operationId,
      requestDigest,
      operationState: "COMPLETED",
      outboxState: "ACKNOWLEDGED",
      attemptNumber: 1,
      eventId: "directory-terminal-event-tampered",
      eventRevision: 2,
      acceptanceEventId: attestation.directoryAcceptanceEventId,
      directoryAcceptanceDigest: attestation.directoryAcceptanceDigest,
      outboxId: receipt.registryAdmissionProof.outboxId,
      admissionId: receipt.admissionId,
      registryLinkageDigest: receipt.registryAdmissionProof.registryLinkageDigest,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
      terminalAttestation: assertion,
      terminalAttestationDigest,
    }, { publicKeys: attestation.publicKeys, keyStatus: attestation.keyStatus });

    const result = await stub.resolvePermitAdmission({
      tenantId: "tenant-terminal-attestor-tampered",
      operationType: "execution_start",
      schedulerNamespace: "scheduler-default",
      scheduledWindow: "window-001",
    });
    expect(result).toMatchObject({
      resolved: false,
      replayed: false,
      operatorHold: true,
      reason: "DIRECTORY_TERMINAL_ATTESTATION_INVALID",
    });
    expect(await admissionCounts(stub, "tenant-terminal-attestor-tampered")).toMatchObject({
      roots: 1,
      locks: 1,
      resolutionReceipts: 0,
    });
  });

  it("holds the scope when Directory acceptance digest disagrees with the Ledger Registry proof", async () => {
    const tenantId = "tenant-directory-acceptance-digest-mismatch";
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("permit-directory-acceptance-digest-mismatch"));
    await setupTenant(stub, tenantId);
    const admission = await reserve(stub, {
      tenantId,
      taskId: "task-directory-acceptance-digest-mismatch",
      permitJti: "esp-directory-acceptance-digest-mismatch",
    });
    const receipt = await makeLedgerReceipt({
      tenantId,
      projectId: "project-001",
      taskId: "task-directory-acceptance-digest-mismatch",
    });
    await installLedgerReceipt(stub, receipt);
    const attestation = await makeTerminalAttestation(receipt, admission, {
      directoryAcceptanceDigest: "a".repeat(64),
    });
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
      eventId: "directory-terminal-event-acceptance-digest-mismatch",
      eventRevision: 2,
      acceptanceEventId: attestation.directoryAcceptanceEventId,
      directoryAcceptanceDigest: attestation.directoryAcceptanceDigest,
      outboxId: receipt.registryAdmissionProof.outboxId,
      admissionId: receipt.admissionId,
      registryLinkageDigest: receipt.registryAdmissionProof.registryLinkageDigest,
      sourceLedgerReceiptDigest: receipt.receiptDigest,
      terminalAttestation: attestation.assertion,
      terminalAttestationDigest: attestation.digest,
    }, { publicKeys: attestation.publicKeys, keyStatus: attestation.keyStatus });

    await expectPermitScopeHeld(stub, tenantId, "DIRECTORY_RECEIPT_INVALID");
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
    const attestation = await makeTerminalAttestation(receipt, admission);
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
      acceptanceEventId: attestation.directoryAcceptanceEventId,
      directoryAcceptanceDigest: attestation.directoryAcceptanceDigest,
      outboxId: receipt.registryAdmissionProof.outboxId,
      admissionId: receipt.admissionId,
      registryLinkageDigest: receipt.registryAdmissionProof.registryLinkageDigest,
      sourceLedgerReceiptDigest: "e".repeat(64),
      terminalAttestation: attestation.assertion,
      terminalAttestationDigest: attestation.digest,
    }, { publicKeys: attestation.publicKeys, keyStatus: attestation.keyStatus });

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
    await installLedgerReceipt(stub, receipt);
    // Corrupt the already-canonical v3 receipt after fixture installation.
    // installLedgerReceipt computes the v3 digest; tampering before installation
    // would be silently overwritten by the fixture helper.
    receipt.receiptDigest = "0".repeat(64);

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

  it("accepts the Ledger v3 Registry-proof receipt before checking Directory terminality", async () => {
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
});
