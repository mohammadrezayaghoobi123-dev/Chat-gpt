import { beforeAll, describe, expect, it } from "vitest";
import { createTaskAdmissionGrant, admissionTextDigest, taskAdmissionDigest } from "../orchestrator-admission.js";
import { createPlatformAdmissionProofFixture } from "./platform-admission-proof-fixture.js";
import runtime from "../orchestrator-runtime/worker.js";
import {
  createRuntimeCallerAssertion,
  runtimeRequestDigest,
  verifyRuntimeCallerAssertion,
} from "../orchestrator-runtime/caller-identity.js";
import {
  verifyOrchestratorWorkerAssertion,
  verifyWorkerAssertion,
} from "../orchestrator-worker-identity.js";

const CALLER_KEYS = JSON.stringify({
  scheduler: "a".repeat(64),
  mcp_ingress: "b".repeat(64),
  "tenant-control": "d".repeat(64),
});
const LEDGER_HMAC_KEYS = JSON.stringify({ test: "c".repeat(64) });
const CALLER_KIDS = Object.freeze({
  scheduler: "scheduler",
  mcp_ingress: "mcp_ingress",
  tenant_control: "tenant-control",
});
let LEDGER_PRIVATE_KEYS;
let LEDGER_PUBLIC_KEYS;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  LEDGER_PRIVATE_KEYS = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.privateKey) });
  LEDGER_PUBLIC_KEYS = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.publicKey) });
});

function makeEnv(ledger, overrides = {}) {
  return {
    ORCHESTRATOR_LEDGER_ID: "platform-task-admission-global-v1",
    ORCHESTRATOR_CALLER_ASSERTION_KEYS: CALLER_KEYS,
    ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS: LEDGER_PRIVATE_KEYS,
    ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID: "test",
    LEDGER_WORKER_ASSERTION_KEYS: LEDGER_HMAC_KEYS,
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "test",
    ORCHESTRATOR_LEDGER: {
      idFromName(name) {
        return name;
      },
      get() {
        return ledger;
      },
    },
    ...overrides,
  };
}

function request(body, assertion) {
  return new Request("https://orchestrator-runtime.internal/internal/v1/ledger", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orchestrator-protocol": "1",
      "x-orchestrator-caller-assertion": assertion,
    },
    body: JSON.stringify(body),
  });
}

async function signedRequest(body, role, principalId) {
  const nowMs = Date.now();
  const requestSha256 = await runtimeRequestDigest(body);
  const assertion = await createRuntimeCallerAssertion(CALLER_KEYS, CALLER_KIDS[role], {
    principalId,
    role,
    operation: body.operation,
    requestSha256,
    nowMs,
  });
  const verified = await verifyRuntimeCallerAssertion(CALLER_KEYS, assertion, {
    operation: body.operation,
    requestSha256,
    nowMs: Date.now(),
  });
  return { request: request(body, assertion), caller: verified };
}

describe("private Runtime Scheduler/Registry capability boundary", () => {
  it("fails closed when configured Ledger identity drifts from the existing Scheduler Ledger", async () => {
    let ledgerCalls = 0;
    const ledger = {
      async prepareRegistryClaimForAdmission() {
        ledgerCalls += 1;
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const env = makeEnv(ledger, { ORCHESTRATOR_LEDGER_ID: "orchestrator-ledger-v1" });
    const body = {
      operation: "prepareRegistryClaimForAdmission",
      input: {
        tenantId: "tenant-runtime-registry",
        projectId: "project-runtime-registry",
        taskId: "task-runtime-registry",
      },
    };
    const signed = await signedRequest(body, "scheduler", "orchestrator-scheduler");
    const response = await runtime.fetch(signed.request, env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "runtime_unavailable" });
    expect(ledgerCalls).toBe(0);
  });

  it("translates a verified Scheduler Registry-preparation call into exact Ledger-scoped assertions", async () => {
    const scope = {
      tenantId: "tenant-runtime-registry",
      projectId: "project-runtime-registry",
      taskId: "task-runtime-registry",
    };
    let received;
    const ledger = {
      async prepareRegistryClaimForAdmission(input) {
        received = input;
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const env = makeEnv(ledger);
    const body = { operation: "prepareRegistryClaimForAdmission", input: scope };
    const signed = await signedRequest(body, "scheduler", "orchestrator-scheduler");
    const response = await runtime.fetch(signed.request, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" },
    });
    expect(received).toMatchObject(scope);
    expect(typeof received.runtimeAssertion).toBe("string");
    expect(typeof received.orchestratorAssertion).toBe("string");

    await expect(verifyWorkerAssertion(LEDGER_HMAC_KEYS, received.runtimeAssertion, {
      subject: "orchestrator-runtime",
      role: "agent",
      operation: "prepareRegistryClaimForAdmission",
      ...scope,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      subject: "orchestrator-runtime",
      role: "agent",
      operation: "prepareRegistryClaimForAdmission",
      ...scope,
    });

    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.orchestratorAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "prepareRegistryClaimForAdmission",
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: signed.caller.jti,
      ...scope,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: signed.caller.jti,
      ...scope,
    });
  });

  it("verifies the Platform Grant and exact Scheduler/Directory proofs before forwarding scheduled admission", async () => {
    const nowMs = Date.now();
    const issuedAt = Math.floor(nowMs / 1000) - 1;
    const grantPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const privateJwk = await crypto.subtle.exportKey("jwk", grantPair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", grantPair.publicKey);
    delete privateJwk.alg;
    delete publicJwk.alg;
    delete publicJwk.d;
    const grantPrivateKeys = JSON.stringify({ test: privateJwk });
    const grantPublicKeys = JSON.stringify({ test: publicJwk });
    const task = {
      taskId: "task-runtime-scheduled-01",
      tenantId: "tenant-runtime-scheduled",
      projectId: "project-runtime-scheduled",
      state: "SCHEDULED",
      version: 1,
      createdAt: nowMs - 100,
      updatedAt: nowMs - 50,
      executorId: "worker-runtime-scheduled",
      agentRound: 0,
    };
    const idempotencyKey = "runtime-scheduled-idempotency";
    const inputHash = "e".repeat(64);
    const taskDigest = await taskAdmissionDigest(task);
    const claims = {
      principalId: "principal-runtime-scheduler",
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      taskDigest,
      idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
      inputHash,
      membershipId: "membership-runtime-scheduler",
      membershipVersion: 1,
      policyScopeEpoch: 1,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "*",
      policyDecisionId: "policy-runtime-scheduler",
      action: "task.create",
      resourceDigest: taskDigest,
      admissionId: "admission-runtime-scheduler",
      signerKeysetVersion: 1,
      jti: "admission-jti-runtime-scheduler-0001",
      issuedAt,
      expiresAt: issuedAt + 60,
    };
    const proofs = await createPlatformAdmissionProofFixture(claims, nowMs);
    const grant = await createTaskAdmissionGrant(grantPrivateKeys, "test", claims, proofs);
    let received;
    const ledger = {
      async createTask(input) {
        received = input;
        return { created: true, taskId: task.taskId };
      },
    };
    const env = makeEnv(ledger, {
      ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS: grantPublicKeys,
      ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_POLICY: JSON.stringify({
        keysetVersion: 1,
        keyStatusSet: { test: { status: "active" } },
      }),
      PLATFORM_ADMISSION_SCHEDULER_PUBLIC_KEYS: proofs.trustedSchedulerPublicKeys,
      PLATFORM_ADMISSION_DIRECTORY_PUBLIC_KEYS: proofs.trustedDirectoryPublicKeys,
    });
    const body = {
      operation: "createScheduledTask",
      input: {
        task,
        idempotencyKey,
        inputHash,
        admissionGrant: grant,
        schedulerAssertion: proofs.schedulerAssertion,
        directoryReceipt: proofs.directoryReceipt,
      },
    };
    const signed = await signedRequest(body, "scheduler", "orchestrator-scheduler");
    const response = await runtime.fetch(signed.request, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { created: true, taskId: task.taskId },
    });
    expect(received).toMatchObject({
      task,
      idempotencyKey,
      inputHash,
      workerId: "orchestrator-runtime",
      admissionGrant: grant,
      schedulerAssertion: proofs.schedulerAssertion,
      directoryReceipt: proofs.directoryReceipt,
    });
    expect(received.workerAssertion).not.toContain(grant);
    expect(received.orchestratorAssertion).toBeDefined();
    await expect(verifyWorkerAssertion(LEDGER_HMAC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "system",
      operation: "createTask",
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      subject: "orchestrator-runtime",
      role: "system",
      operation: "createTask",
    });
    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.orchestratorAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "createScheduledTask",
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: signed.caller.jti,
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      actorId: "orchestrator-scheduler",
      actorRole: "scheduler",
      jti: signed.caller.jti,
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
    });
  });

  it("routes tenant-control revocation through the tenant-keyed Ledger object and preserves the Directory assertion", async () => {
    const tenantId = "tenant-runtime-revocation";
    const transitionAssertion = "signed-directory-transition-assertion";
    let selectedLedgerName;
    let received;
    const ledger = {
      async applyMembershipRevocationFence(input) {
        received = input;
        return { applied: true, replay: false, transitionId: "transition-runtime-revocation" };
      },
    };
    const env = makeEnv(ledger, {
      ORCHESTRATOR_LEDGER: {
        idFromName(name) { selectedLedgerName = name; return name; },
        get(id) { expect(id).toBe(tenantId); return ledger; },
      },
    });
    const body = {
      operation: "applyMembershipRevocationFence",
      input: { tenantId, transitionId: "transition-runtime-revocation", transitionAssertion },
    };
    const signed = await signedRequest(body, "tenant_control", "tenant-directory-control");
    const response = await runtime.fetch(signed.request, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { applied: true, replay: false, transitionId: "transition-runtime-revocation" },
    });
    expect(selectedLedgerName).toBe(tenantId);
    expect(received.transitionAssertion).toBe(transitionAssertion);
    expect(received.expectedTenantId).toBe(tenantId);
    expect(received.expectedTransitionId).toBe("transition-runtime-revocation");
    expect(Number.isSafeInteger(received.now)).toBe(true);
    expect(received.now).toBeGreaterThan(0);
    await expect(verifyWorkerAssertion(LEDGER_HMAC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "system",
      operation: "applyMembershipRevocationFence",
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      subject: "orchestrator-runtime",
      role: "system",
      operation: "applyMembershipRevocationFence",
    });
    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.orchestratorAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "applyMembershipRevocationFence",
      actorId: "tenant-directory-control",
      actorRole: "tenant_control",
      jti: signed.caller.jti,
      tenantId,
      projectId: null,
      taskId: null,
      transitionId: "transition-runtime-revocation",
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      actorId: "tenant-directory-control",
      actorRole: "tenant_control",
      jti: signed.caller.jti,
      tenantId,
      projectId: null,
      taskId: null,
      transitionId: "transition-runtime-revocation",
    });
  });

  it("keeps tenant-control and Scheduler capabilities mutually exclusive", async () => {
    const revocationBody = {
      operation: "applyMembershipRevocationFence",
      input: { tenantId: "tenant-runtime-revocation", transitionAssertion: "signed-transition" },
    };
    const requestSha256 = await runtimeRequestDigest(revocationBody);
    await expect(createRuntimeCallerAssertion(CALLER_KEYS, CALLER_KIDS.mcp_ingress, {
      principalId: "oidc:v1:" + "d".repeat(64),
      role: "mcp_ingress",
      operation: "applyMembershipRevocationFence",
      requestSha256,
      nowMs: Date.now(),
    })).rejects.toMatchObject({ code: "RUNTIME_CALLER_ASSERTION_REJECTED" });

    const scheduledBody = {
      operation: "createScheduledTask",
      input: { task: {}, idempotencyKey: "x", inputHash: "e".repeat(64) },
    };
    const scheduledDigest = await runtimeRequestDigest(scheduledBody);
    await expect(createRuntimeCallerAssertion(CALLER_KEYS, CALLER_KIDS.tenant_control, {
      principalId: "tenant-directory-control",
      role: "tenant_control",
      operation: "createScheduledTask",
      requestSha256: scheduledDigest,
      nowMs: Date.now(),
    })).rejects.toMatchObject({ code: "RUNTIME_CALLER_ASSERTION_REJECTED" });
  });

  it("rejects tenant-control requests that omit the signed transition ID before Ledger resolution", async () => {
    let ledgerCalls = 0;
    const ledger = {
      async applyMembershipRevocationFence() {
        ledgerCalls += 1;
        return { applied: true, replay: false, transitionId: "unexpected" };
      },
    };
    const body = {
      operation: "applyMembershipRevocationFence",
      input: { tenantId: "tenant-runtime-revocation", transitionAssertion: "signed-transition" },
    };
    const signed = await signedRequest(body, "tenant_control", "tenant-directory-control");
    const response = await runtime.fetch(signed.request, makeEnv(ledger));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(ledgerCalls).toBe(0);
  });

  it("rejects malformed tenant transition assertions before resolving the Ledger object", async () => {
    let ledgerCalls = 0;
    const ledger = {
      async applyMembershipRevocationFence() {
        ledgerCalls += 1;
        return { applied: true, replay: false, transitionId: "unexpected" };
      },
    };
    const body = {
      operation: "applyMembershipRevocationFence",
      input: { tenantId: "tenant-runtime-revocation", transitionId: "transition-runtime-revocation", transitionAssertion: "" },
    };
    const signed = await signedRequest(body, "tenant_control", "tenant-directory-control");
    const response = await runtime.fetch(signed.request, makeEnv(ledger));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "caller_not_authorized" });
    expect(ledgerCalls).toBe(0);
  });

  it("does not mint MCP-ingress assertions for the Scheduler-only Registry operation", async () => {
    const body = {
      operation: "prepareRegistryClaimForAdmission",
      input: {
        tenantId: "tenant-runtime-registry",
        projectId: "project-runtime-registry",
        taskId: "task-runtime-registry",
      },
    };
    const requestSha256 = await runtimeRequestDigest(body);
    await expect(createRuntimeCallerAssertion(CALLER_KEYS, "mcp_ingress", {
      principalId: "oidc:v1:" + "d".repeat(64),
      role: "mcp_ingress",
      operation: "prepareRegistryClaimForAdmission",
      requestSha256,
      nowMs: Date.now(),
    })).rejects.toMatchObject({ code: "RUNTIME_CALLER_ASSERTION_REJECTED" });
  });

  it("rejects Scheduler authority from the human-only Task admission operation", async () => {
    const body = {
      operation: "createHumanTask",
      input: {
        principalId: "oidc:v1:" + "d".repeat(64),
        task: {
          taskId: "task-human-only",
          tenantId: "tenant-human-only",
          projectId: "project-human-only",
        },
        idempotencyKey: "human-only-idempotency",
        inputHash: "e".repeat(64),
        admissionGrant: "ad1.test.invalid.invalid",
      },
    };
    const requestSha256 = await runtimeRequestDigest(body);
    await expect(createRuntimeCallerAssertion(CALLER_KEYS, "scheduler", {
      principalId: "orchestrator-scheduler",
      role: "scheduler",
      operation: "createHumanTask",
      requestSha256,
      nowMs: Date.now(),
    })).rejects.toMatchObject({ code: "RUNTIME_CALLER_ASSERTION_REJECTED" });

    const ledger = { async createHumanTask() { throw new Error("Ledger must not be called."); } };
    const spoofed = await signedRequest(body, "mcp_ingress", "orchestrator-scheduler");
    const response = await runtime.fetch(spoofed.request, makeEnv(ledger));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "caller_not_authorized" });
  });

  it("fails closed for an authenticated human caller before resolving the Ledger binding", async () => {
    let ledgerResolutionCalls = 0;
    let ledgerMutationCalls = 0;
    const ledger = {
      async createTask() { ledgerMutationCalls += 1; },
      async createHumanTask() { ledgerMutationCalls += 1; },
    };
    const env = makeEnv(ledger, {
      ORCHESTRATOR_LEDGER: {
        idFromName(name) {
          ledgerResolutionCalls += 1;
          return name;
        },
        get() {
          ledgerResolutionCalls += 1;
          return ledger;
        },
      },
    });
    const principalId = "oidc:v1:" + "d".repeat(64);
    const body = {
      operation: "createHumanTask",
      input: { principalId },
    };
    const signed = await signedRequest(body, "mcp_ingress", principalId);
    const response = await runtime.fetch(signed.request, env);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "tenant_directory_private_rpc_not_approved",
    });
    expect(ledgerResolutionCalls).toBe(0);
    expect(ledgerMutationCalls).toBe(0);
  });

  it("rejects caller-supplied Ledger capabilities and timestamps before any Ledger call", async () => {
    let calls = 0;
    const ledger = {
      async prepareRegistryClaimForAdmission() {
        calls += 1;
        return { registryRequired: false, claimed: false, reason: "REGISTRY_OPERATION_NOT_REQUIRED" };
      },
    };
    const body = {
      operation: "prepareRegistryClaimForAdmission",
      input: {
        tenantId: "tenant-runtime-registry",
        projectId: "project-runtime-registry",
        taskId: "task-runtime-registry",
        workerAssertion: "caller-minted",
        now: 1,
      },
    };
    const signed = await signedRequest(body, "scheduler", "orchestrator-scheduler");
    const response = await runtime.fetch(signed.request, makeEnv(ledger));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    expect(calls).toBe(0);
  });
});
