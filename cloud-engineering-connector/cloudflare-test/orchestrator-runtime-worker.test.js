import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import runtime from "../orchestrator-runtime/worker.js";
import { verifyOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskAdmissionGrant, admissionTextDigest, taskAdmissionDigest, taskAdmissionGrantDigest } from "../orchestrator-admission.js";
import { createRuntimeCallerAssertion, runtimeRequestDigest, verifyRuntimeCallerAssertion } from "../orchestrator-runtime/caller-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
let LEDGER_PRIVATE_KEYS;
let LEDGER_PUBLIC_KEYS;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  LEDGER_PRIVATE_KEYS = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.privateKey) });
  LEDGER_PUBLIC_KEYS = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.publicKey) });
});
const CALLER_KEYS = JSON.stringify({
  agent: "a".repeat(64),
  scheduler: "b".repeat(64),
  webhook: "c".repeat(64),
  publisher: "d".repeat(64),
  consumer: "e".repeat(64),
  archiver: "f".repeat(64),
  owner: "0".repeat(64),
});
const CALLER_KID_BY_ROLE = Object.freeze({
  agent: "agent",
  scheduler: "scheduler",
  webhook_ingress: "webhook",
  outbox_publisher: "publisher",
  outbox_consumer: "consumer",
  outbox_dlq_archiver: "archiver",
  owner_webhook: "owner",
});

function makeEnv(ledgerStub, overrides = {}) {
  return {
    ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS: LEDGER_PRIVATE_KEYS,
    ORCHESTRATOR_CALLER_ASSERTION_KEYS: CALLER_KEYS,
    ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID: "test",
    ORCHESTRATOR_LEDGER_ID: "orchestrator-ledger-v1",
    ORCHESTRATOR_LEDGER: {
      idFromName(name) {
        expect(name).toBe("orchestrator-ledger-v1");
        return name;
      },
      get(id) {
        expect(id).toBe("orchestrator-ledger-v1");
        return ledgerStub;
      },
    },
    TENANT_DIRECTORY: {
      idFromName(name) { return name; },
      get(id) {
        return {
          authorizeProjectAction(input) {
            return {
              principalId: input.principalId,
              tenantId: input.tenantId,
              projectId: input.projectId,
              action: input.action,
              resourceDigest: input.resourceDigest,
              membershipId: "membership-42",
              membershipVersion: input.expectedMembershipVersion,
              policyScopeEpoch: 0,
              effect: "allow",
              decisionId: "policy-decision-42",
              policyVersion: "task-create-policy-v1",
              policyRuleVersion: 1,
              policyRuleResourceDigest: input.resourceDigest,
            };
          },
        };
      },
    },
    ...overrides,
  };
}

function request(body, path = "/internal/v1/ledger", callerAssertion) {
  return new Request("https://orchestrator-runtime.internal" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orchestrator-protocol": "1",
      ...(callerAssertion ? { "x-orchestrator-caller-assertion": callerAssertion } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function signedRequest(body, env, role, principalId, path = "/internal/v1/ledger") {
  const nowMs = Date.now();
  const requestSha256 = await runtimeRequestDigest(body);
  const kid = CALLER_KID_BY_ROLE[role];
  const assertion = await createRuntimeCallerAssertion(CALLER_KEYS, kid, {
    principalId,
    role,
    operation: body.operation,
    requestSha256,
    nowMs,
  });
  return request(body, path, assertion);
}


async function makeTaskAdmissionFixture({ taskId, idempotencyKey, inputHash, admissionId, jti }) {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const privateKeySet = JSON.stringify({ test: privateJwk });
  const publicKeySet = JSON.stringify({ test: publicJwk });
  const now = Date.now();
  const task = {
    taskId,
    tenantId: "tenant-alpha",
    projectId: "project-red",
    state: "SCHEDULED",
    version: 1,
    createdAt: now - 100,
    updatedAt: now - 50,
    executorId: "worker-a",
    agentRound: 0,
  };
  const taskDigest = await taskAdmissionDigest(task);
  const grant = await createTaskAdmissionGrant(privateKeySet, "test", {
    principalId: "principal-42",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
    inputHash,
    membershipId: "membership-42",
    membershipVersion: 1,
    policyScopeEpoch: 0,
    policyRuleVersion: 1,
    policyRuleResourceDigest: taskDigest,
    policyDecisionId: "policy-decision-42",
    admissionId,
    jti,
    issuedAt: Math.floor(now / 1000) - 1,
    expiresAt: Math.floor(now / 1000) + 60,
    nowMs: now,
  });
  return { task, taskDigest, idempotencyKey, inputHash, grant, publicKeySet };
}



async function makeTenantDirectoryIssuedAdmissionFixture() {
  const tenantId = "tenant-runtime-issued-grant";
  const principalId = "oidc:v1:" + "d".repeat(64);
  const adminKeys = JSON.stringify({ test: "e".repeat(64) });
  const signingPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const privateKeys = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", signingPair.privateKey) });
  const publicKeys = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", signingPair.publicKey) });
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = adminKeys;
    instance.env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS = privateKeys;
    instance.env.TENANT_DIRECTORY_ADMISSION_ACTIVE_KID = "test";
  });
  const directory = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, tenantId);
  const now = Date.now();
  const membership = {
    principalId,
    membershipId: "membership-runtime-human",
    role: "tenant-member",
    status: "active",
    expectedVersion: 0,
  };
  const membershipAssertion = await createTenantDirectoryAdminAssertion(adminKeys, "test", {
    subject: "tenant-directory-provisioner",
    operation: "upsertMembership",
    tenantId,
    projectId: null,
    nowMs: now,
    target: membership,
  });
  await directory.provisioningStore.upsertMembership({
    assertion: membershipAssertion,
    tenantId,
    principalId,
    membershipId: membership.membershipId,
    role: membership.role,
    status: membership.status,
    expectedVersion: 0,
    now,
  });

  const policy = {
    projectId: "project-runtime-issued",
    principalId,
    action: "task.create",
    resourceDigest: "*",
    effect: "allow",
    policyVersion: "runtime-issued-task-policy-v1",
    status: "active",
    expectedVersion: 0,
  };
  const policyAssertion = await createTenantDirectoryAdminAssertion(adminKeys, "test", {
    subject: "tenant-directory-provisioner",
    operation: "upsertProjectPolicy",
    tenantId,
    projectId: policy.projectId,
    nowMs: now + 1,
    target: policy,
  });
  const policyResult = await directory.provisioningStore.upsertProjectPolicy({
    assertion: policyAssertion,
    tenantId,
    ...policy,
    now: now + 1,
  });

  const task = {
    taskId: "task-runtime-issued-grant",
    tenantId,
    projectId: policy.projectId,
    state: "SCHEDULED",
    version: 1,
    createdAt: now - 100,
    updatedAt: now - 50,
    executorId: "worker-runtime-issued-grant",
    agentRound: 0,
  };
  const idempotencyKey = "runtime-issued-grant-idempotency";
  const inputHash = "f".repeat(64);
  const issued = await directory.admissionGrantStore.issueTaskAdmissionGrant({
    tenantId,
    principalId,
    task,
    idempotencyKey,
    inputHash,
    expectedMembershipVersion: 1,
  });
  return {
    tenantId,
    principalId,
    task,
    idempotencyKey,
    inputHash,
    grant: issued.grant,
    admissionId: issued.admissionId,
    publicKeys,
    policyDecisionId: policyResult.decisionId,
  };
}

describe("private Orchestrator Runtime Worker", () => {
  it("rejects Ledger operations without an authenticated internal caller assertion", async () => {
    let calls = 0;
    const ledger = {
      async claimTask() {
        calls += 1;
        return { claimed: true };
      },
    };
    const response = await runtime.fetch(request({
      operation: "claimTask",
      input: { tenantId: "tenant-alpha", projectId: "project-red", workerId: "agent-alpha" },
    }), makeEnv(ledger));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "caller_authentication_required" });
    expect(calls).toBe(0);
  });

  it("does not treat a shared Agent gateway key as proof of an individual Agent identity", async () => {
    let calls = 0;
    const ledger = {
      async claimTask() {
        calls += 1;
        return { claimed: true };
      },
    };
    const env = makeEnv(ledger);
    const body = {
      operation: "claimTask",
      input: { tenantId: "tenant-alpha", projectId: "project-red", workerId: "agent-victim" },
    };
    // A holder of the shared gateway key can currently mint a token naming any Agent.
    const forgedIdentity = await signedRequest(body, env, "agent", "agent-victim");
    const response = await runtime.fetch(forgedIdentity, env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "agent_identity_provider_unavailable" });
    expect(calls).toBe(0);
  });

  it("fails closed for every Agent-scoped Ledger mutation until independent Agent identity exists", async () => {
    const operations = [
      "claimTask",
      "transitionTask",
      "recordMessage",
      "advanceAgentRound",
      "renewLease",
      "releaseLease",
      "enqueueOutbox",
      "appendAuditEvent",
    ];
    let calls = 0;
    const ledger = Object.fromEntries(operations.map(operation => [
      operation,
      async () => {
        calls += 1;
        return { accepted: true };
      },
    ]));
    const env = makeEnv(ledger);

    for (const operation of operations) {
      const body = {
        operation,
        input: { workerId: "agent-identity-unproven" },
      };
      const response = await runtime.fetch(
        await signedRequest(body, env, "agent", "agent-identity-unproven"),
        env,
      );
      expect(response.status, operation).toBe(503);
      expect(await response.json(), operation).toEqual({
        error: "agent_identity_provider_unavailable",
      });
    }
    expect(calls).toBe(0);
  });

  it("rejects cross-role signing keys and spoofed fixed system principals", async () => {
    let calls = 0;
    const ledger = {
      async createTask() {
        calls += 1;
        return { created: true };
      },
    };
    const env = makeEnv(ledger);
    const body = { operation: "createTask", input: {} };
    const requestSha256 = await runtimeRequestDigest(body);
    const wrongKey = await createRuntimeCallerAssertion(CALLER_KEYS, "agent", {
      principalId: "orchestrator-scheduler",
      role: "scheduler",
      operation: "createTask",
      requestSha256,
      nowMs: Date.now(),
    });
    const wrongKeyResponse = await runtime.fetch(request(body, "/internal/v1/ledger", wrongKey), env);
    expect(wrongKeyResponse.status).toBe(403);
    expect(await wrongKeyResponse.json()).toEqual({ error: "caller_not_authorized" });

    const spoofedPrincipal = await createRuntimeCallerAssertion(CALLER_KEYS, "scheduler", {
      principalId: "scheduler-attacker",
      role: "scheduler",
      operation: "createTask",
      requestSha256,
      nowMs: Date.now(),
    });
    const spoofedResponse = await runtime.fetch(request(body, "/internal/v1/ledger", spoofedPrincipal), env);
    expect(spoofedResponse.status).toBe(403);
    expect(await spoofedResponse.json()).toEqual({ error: "caller_not_authorized" });
    expect(calls).toBe(0);
  });

  it("binds caller assertions to the exact canonical request body", async () => {
    let calls = 0;
    const ledger = {
      async claimOutbox() {
        calls += 1;
        return { claimed: true };
      },
    };
    const env = makeEnv(ledger);
    const original = {
      operation: "claimOutbox",
      input: { leaseMs: 5_000 },
    };
    const assertion = await createRuntimeCallerAssertion(CALLER_KEYS, "publisher", {
      principalId: "orchestrator-outbox-publisher",
      role: "outbox_publisher",
      operation: original.operation,
      requestSha256: await runtimeRequestDigest(original),
      nowMs: Date.now(),
    });
    const modified = {
      ...original,
      input: { ...original.input, leaseMs: 10_000 },
    };
    const response = await runtime.fetch(request(modified, "/internal/v1/ledger", assertion), env);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "caller_authentication_required" });
    expect(calls).toBe(0);
  });

  it("requires and verifies a signed Tenant Directory Task Admission grant before creating a Task", async () => {
    const { task, idempotencyKey, inputHash, grant, publicKeySet } =
      await makeTaskAdmissionFixture({
        taskId: "task-admission-42",
        idempotencyKey: "task-admission-idem-42",
        inputHash: "d".repeat(64),
        admissionId: "admission-42",
        jti: "admission-jti-000001",
      });
    let received;
    const ledger = {
      async createTask(input) {
        received = input;
        return { created: true, taskId: task.taskId };
      },
    };
    const response = await runtime.fetch(await signedRequest({
      operation: "createTask",
      input: { task, idempotencyKey, inputHash, principalId: "principal-42", admissionGrant: grant },
    }, makeEnv(ledger, { TASK_ADMISSION_PUBLIC_KEYS: publicKeySet }), "scheduler", "orchestrator-scheduler"), makeEnv(ledger, { TASK_ADMISSION_PUBLIC_KEYS: publicKeySet }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { created: true, taskId: task.taskId } });
    expect(received.workerId).toBe("orchestrator-scheduler");
    expect(received.task).toEqual(task);
    expect(received.admissionGrant).toBe(grant);
    expect(received.workerAssertion).not.toContain(grant);
    expect(received).not.toHaveProperty("principalId");
    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "createTask",
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      actorId: "orchestrator-scheduler",
      nowMs: Date.now(),
    })).resolves.toMatchObject({ actorId: "orchestrator-scheduler" });
    const verified = await verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "createTask",
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      actorId: "orchestrator-scheduler",
      nowMs: Date.now(),
    });
    expect(verified.admissionEvidence).toMatchObject({
      issuer: "tenant-directory",
      keyId: "test",
      jti: "admission-jti-000001",
      admissionId: "admission-42",
      grantSha256: await taskAdmissionGrantDigest(grant),
      principalId: "principal-42",
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      taskDigest: await taskAdmissionDigest(task),
      idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
      inputHash,
      membershipId: "membership-42",
      membershipVersion: 1,
      policyScopeEpoch: 0,
      policyRuleVersion: 1,
      policyRuleResourceDigest: await taskAdmissionDigest(task),
      policyDecisionId: "policy-decision-42",
      recheckDecisionId: "policy-decision-42",
    });
    expect(verified.admissionEvidence.recheckedAt).toEqual(expect.any(Number));
    expect(verified.admissionEvidence).not.toHaveProperty("admissionGrant");
    expect(JSON.stringify(verified)).not.toContain(grant);
  });

  it("fails closed when Task Admission is missing or does not match the Task", async () => {
    let calls = 0;
    const ledger = { async createTask() { calls += 1; return { created: true }; } };
    const task = {
      taskId: "task-admission-denied",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      state: "SCHEDULED",
      version: 1,
      createdAt: Date.now() - 100,
      updatedAt: Date.now() - 50,
      executorId: "worker-a",
      agentRound: 0,
    };
    const base = {
      operation: "createTask",
      input: {
        task,
        idempotencyKey: "task-admission-denied-idem",
        inputHash: "e".repeat(64),
        principalId: "principal-42",
      },
    };
    const missingGrant = await runtime.fetch(await signedRequest(base, makeEnv(ledger, { TASK_ADMISSION_PUBLIC_KEYS: KEY_SET }), "scheduler", "orchestrator-scheduler"), makeEnv(ledger, {
      TASK_ADMISSION_PUBLIC_KEYS: KEY_SET,
    }));
    expect(missingGrant.status).toBe(403);
    expect(calls).toBe(0);

    const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const privateKeySet = JSON.stringify({ test: privateJwk });
    const publicKeySet = JSON.stringify({ test: publicJwk });
    const now = Date.now();
    const idempotencyKey = "task-admission-denied-idem";
    const inputHash = "e".repeat(64);
    const taskDigest = await taskAdmissionDigest(task);
    const grant = await createTaskAdmissionGrant(privateKeySet, "test", {
      principalId: "principal-42",
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      taskDigest,
      idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
      inputHash,
      membershipId: "membership-42",
      membershipVersion: 1,
      policyScopeEpoch: 0,
      policyRuleVersion: 1,
      policyRuleResourceDigest: taskDigest,
      policyDecisionId: "policy-decision-42",
      admissionId: "admission-42",
      jti: "admission-jti-000002",
      issuedAt: Math.floor(now / 1000) - 1,
      expiresAt: Math.floor(now / 1000) + 60,
      nowMs: now,
    });
    const changedTask = { ...task, taskId: "task-admission-other" };
    const env = makeEnv(ledger, { TASK_ADMISSION_PUBLIC_KEYS: publicKeySet });
    const mismatchedGrant = await runtime.fetch(await signedRequest({
      operation: "createTask",
      input: {
        task: changedTask,
        idempotencyKey,
        inputHash,
        principalId: "principal-42",
        admissionGrant: grant,
      },
    }, env, "scheduler", "orchestrator-scheduler"), env);
    expect(mismatchedGrant.status).toBe(403);
    expect(calls).toBe(0);
  });

  it("never forwards an Admission Grant to non-createTask Ledger operations", async () => {
    let received;
    const ledger = {
      async claimOutbox(input) {
        received = input;
        return { claimed: false, reason: "NO_OUTBOX_AVAILABLE" };
      },
    };
    const grant = "ad1.test.transient-bearer-material";
    const env = makeEnv(ledger);
    const response = await runtime.fetch(await signedRequest({
      operation: "claimOutbox",
      input: { leaseMs: 10_000, admissionGrant: grant },
    }, env, "outbox_publisher", "orchestrator-outbox-publisher"), env);

    expect(response.status).toBe(200);
    expect(received).not.toHaveProperty("admissionGrant");
  });

  it("uses a fixed system principal and reserved scope for Outbox Publisher operations", async () => {
    let received;
    const ledger = {
      async claimOutbox(input) {
        received = input;
        return { claimed: false, reason: "NO_OUTBOX_AVAILABLE" };
      },
    };
    const response = await runtime.fetch(await signedRequest({
      operation: "claimOutbox",
      input: { leaseMs: 10_000 },
    }, makeEnv(ledger), "outbox_publisher", "orchestrator-outbox-publisher"), makeEnv(ledger));

    expect(response.status).toBe(200);
    expect(received.workerId).toBe("orchestrator-outbox-publisher");
    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "claimOutbox",
      tenantId: "platform",
      projectId: "outbox-publisher",
      taskId: null,
      actorId: "orchestrator-outbox-publisher",
      nowMs: Date.now(),
    })).resolves.toMatchObject({ actorId: "orchestrator-outbox-publisher" });
  });

  it("binds Outbox receipt capabilities to the exact event and envelope", async () => {
    let received;
    const ledger = {
      async recordOutboxReceipt(input) {
        received = input;
        return { recorded: true };
      },
    };
    const input = {
      eventId: "outbox-event-0001",
      eventType: "task.created",
      idempotencyKey: "outbox-idem-0001",
      taskId: "task-42",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      leaseGeneration: 3,
      createdAt: 1_800_000_000_000,
      schemaVersion: 1,
      envelopeSha256: "b".repeat(64),
    };
    const response = await runtime.fetch(await signedRequest({
      operation: "recordOutboxReceipt",
      input,
    }, makeEnv(ledger), "outbox_consumer", "orchestrator-outbox-consumer"), makeEnv(ledger));

    expect(response.status).toBe(200);
    expect(received.consumerId).toBe("orchestrator-outbox-consumer");
    await expect(verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "recordOutboxReceipt",
      tenantId: input.tenantId,
      projectId: input.projectId,
      taskId: input.taskId,
      actorId: "orchestrator-outbox-consumer",
      ...input,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      actorId: "orchestrator-outbox-consumer",
      eventId: input.eventId,
      leaseGeneration: input.leaseGeneration,
      envelopeSha256: input.envelopeSha256,
    });
  });

  it("fails closed for Owner commands until an independent proof issuer is integrated", async () => {
    let calls = 0;
    const ledger = {
      getTaskScope() {
        calls += 1;
        return { tenantId: "tenant-alpha", projectId: "project-red" };
      },
      async executeOwnerCommand() {
        calls += 1;
        return { applied: true };
      },
    };
    const input = {
      assertion: "owner-proof-token",
      assertionContext: { actorId: "owner-42" },
      command: { taskId: "task-42", operation: "cancel" },
      bodySha256: "c".repeat(64),
      provenance: { eventName: "issue_comment.created" },
    };
    const response = await runtime.fetch(await signedRequest({
      operation: "executeOwnerCommand",
      input,
    }, makeEnv(ledger), "owner_webhook", "github-owner-webhook"), makeEnv(ledger));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "owner_proof_provider_unavailable" });
    expect(calls).toBe(0);
  });

  it("fails closed when signing secrets or the Ledger binding are unavailable", async () => {
    const ledger = { async claimOutbox() { return { claimed: true }; } };
    const body = { operation: "claimOutbox", input: { leaseMs: 5_000 } };
    const missingSecret = await runtime.fetch(await signedRequest(body, makeEnv(ledger), "outbox_publisher", "orchestrator-outbox-publisher"), makeEnv(ledger, {
      ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS: undefined,
    }));
    expect(missingSecret.status).toBe(503);
    expect(await missingSecret.json()).toEqual({ error: "runtime_signing_not_configured" });

    const missingBinding = await runtime.fetch(await signedRequest(body, makeEnv(ledger), "outbox_publisher", "orchestrator-outbox-publisher"), {
      ORCHESTRATOR_LEDGER_SIGNING_PRIVATE_KEYS: LEDGER_PRIVATE_KEYS,
      ORCHESTRATOR_LEDGER_SIGNING_ACTIVE_KID: "test",
      ORCHESTRATOR_CALLER_ASSERTION_KEYS: CALLER_KEYS,
    });
    expect(missingBinding.status).toBe(503);
    expect(await missingBinding.json()).toEqual({ error: "ledger_binding_unavailable" });
  });

  it("rejects caller-supplied capabilities, timestamps, unknown operations, and non-internal routes", async () => {
    const ledger = { async claimTask() { return { claimed: true }; } };
    const env = makeEnv(ledger);
    const suppliedAssertion = await runtime.fetch(request({
      operation: "claimTask",
      input: {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "agent-alpha",
        workerAssertion: "caller-controlled",
      },
    }), env);
    expect(suppliedAssertion.status).toBe(400);

    const suppliedTime = await runtime.fetch(request({
      operation: "claimTask",
      input: {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "agent-alpha",
        now: 1,
      },
    }), env);
    expect(suppliedTime.status).toBe(400);

    const unknownOperation = await runtime.fetch(request({
      operation: "ensureSchema",
      input: {},
    }), env);
    expect(unknownOperation.status).toBe(400);

    const callerScope = await runtime.fetch(request({
      operation: "executeOwnerCommand",
      scope: { tenantId: "tenant-attacker", projectId: "project-attacker", taskId: "task-42" },
      input: {
        assertion: "owner-proof-token",
        assertionContext: { actorId: "owner-42" },
        command: { taskId: "task-42", operation: "cancel" },
      },
    }), env);
    expect(callerScope.status).toBe(400);
    expect(await callerScope.json()).toEqual({ error: "invalid_request_envelope" });

    const wrongPath = await runtime.fetch(request({
      operation: "claimTask",
      input: { tenantId: "tenant-alpha", projectId: "project-red", workerId: "agent-alpha" },
    }, "/"), env);
    expect(wrongPath.status).toBe(404);
  });

  it("rechecks current Tenant Directory membership and task.create policy before Ledger admission", async () => {
    const { task, taskDigest, idempotencyKey, inputHash, grant, publicKeySet } =
      await makeTaskAdmissionFixture({
        taskId: "task-directory-recheck",
        idempotencyKey: "task-directory-recheck-idem",
        inputHash: "a".repeat(64),
        admissionId: "admission-directory-recheck",
        jti: "admission-jti-directory-0001",
      });
    let ledgerCalls = 0;
    let directoryRequest;
    const ledger = {
      async createTask() {
        ledgerCalls += 1;
        return { created: true };
      },
    };
    const env = makeEnv(ledger, {
      TASK_ADMISSION_PUBLIC_KEYS: publicKeySet,
      TENANT_DIRECTORY: {
        idFromName(name) {
          expect(name).toBe("tenant-alpha");
          return name;
        },
        get(id) {
          expect(id).toBe("tenant-alpha");
          return {
            authorizeProjectAction(input) {
              directoryRequest = input;
              return {
                principalId: "principal-42",
                tenantId: "tenant-alpha",
                projectId: "project-red",
                action: "task.create",
                resourceDigest: taskDigest,
                membershipId: "membership-42",
                membershipVersion: 1,
                policyScopeEpoch: 0,
                effect: "deny",
                decisionId: "default-deny-current-policy",
                policyVersion: "default-deny-v1",
                policyRuleVersion: null,
              };
            },
          };
        },
      },
    });
    const response = await runtime.fetch(await signedRequest({
      operation: "createTask",
      input: { task, idempotencyKey, inputHash, principalId: "principal-42", admissionGrant: grant },
    }, env, "scheduler", "orchestrator-scheduler"), env);

    expect(response.status).toBe(403);
    expect(directoryRequest).toMatchObject({
      tenantId: "tenant-alpha",
      principalId: "principal-42",
      projectId: "project-red",
      action: "task.create",
      resourceDigest: taskDigest,
      expectedMembershipVersion: 1,
    });
    expect(ledgerCalls).toBe(0);
  });

  it("fails closed when the live Tenant Directory rule resource digest differs from the signed grant", async () => {
    const { task, taskDigest, idempotencyKey, inputHash, grant, publicKeySet } =
      await makeTaskAdmissionFixture({
        taskId: "task-directory-rule-digest",
        idempotencyKey: "task-directory-rule-digest-idem",
        inputHash: "b".repeat(64),
        admissionId: "admission-directory-rule-digest",
        jti: "admission-jti-directory-rule-digest",
      });
    let ledgerCalls = 0;
    const ledger = {
      async createTask() {
        ledgerCalls += 1;
        return { created: true };
      },
    };
    const env = makeEnv(ledger, {
      TASK_ADMISSION_PUBLIC_KEYS: publicKeySet,
      TENANT_DIRECTORY: {
        idFromName(name) { return name; },
        get(id) {
          return {
            authorizeProjectAction(input) {
              return {
                principalId: input.principalId,
                tenantId: input.tenantId,
                projectId: input.projectId,
                action: input.action,
                resourceDigest: input.resourceDigest,
                membershipId: "membership-42",
                membershipVersion: 1,
                policyScopeEpoch: 0,
                effect: "allow",
                decisionId: "policy-decision-42",
                policyVersion: "task-create-policy-v1",
                policyRuleVersion: 1,
                policyRuleResourceDigest: "f".repeat(64),
              };
            },
          };
        },
      },
    });
    const response = await runtime.fetch(await signedRequest({
      operation: "createTask",
      input: { task, idempotencyKey, inputHash, principalId: "principal-42", admissionGrant: grant },
    }, env, "scheduler", "orchestrator-scheduler"), env);
    expect(response.status).toBe(403);
    expect(ledgerCalls).toBe(0);
    expect(taskDigest).not.toBe("f".repeat(64));
  });


  it("issues a Grant from the real TenantDirectory and forwards that exact token through Runtime", async () => {
    const fixture = await makeTenantDirectoryIssuedAdmissionFixture();
    let received;
    const ledger = {
      async createTask(input) {
        received = input;
        return { created: true, taskId: fixture.task.taskId };
      },
    };
    const runtimeEnv = makeEnv(ledger, {
      TASK_ADMISSION_PUBLIC_KEYS: fixture.publicKeys,
      TENANT_DIRECTORY: env.TENANT_DIRECTORY,
    });
    const body = {
      operation: "createTask",
      input: {
        task: fixture.task,
        idempotencyKey: fixture.idempotencyKey,
        inputHash: fixture.inputHash,
        principalId: fixture.principalId,
        admissionGrant: fixture.grant,
      },
    };
    const response = await runtime.fetch(
      await signedRequest(body, runtimeEnv, "scheduler", "orchestrator-scheduler"),
      runtimeEnv,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { created: true, taskId: fixture.task.taskId },
    });
    expect(received.admissionGrant).toBe(fixture.grant);
    expect(received.task).toEqual(fixture.task);
    expect(received.workerAssertion).not.toContain(fixture.grant);
    expect(received).not.toHaveProperty("principalId");

    const verified = await verifyOrchestratorWorkerAssertion(LEDGER_PUBLIC_KEYS, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "createTask",
      tenantId: fixture.tenantId,
      projectId: fixture.task.projectId,
      taskId: fixture.task.taskId,
      actorId: "orchestrator-scheduler",
      nowMs: Date.now(),
    });
    expect(verified.admissionEvidence).toMatchObject({
      issuer: "tenant-directory",
      keyId: "test",
      admissionId: fixture.admissionId,
      principalId: fixture.principalId,
      tenantId: fixture.tenantId,
      projectId: fixture.task.projectId,
      taskId: fixture.task.taskId,
      taskDigest: await taskAdmissionDigest(fixture.task),
      idempotencyKeyDigest: await admissionTextDigest(fixture.idempotencyKey),
      inputHash: fixture.inputHash,
      membershipId: "membership-runtime-human",
      membershipVersion: 1,
      policyScopeEpoch: 1,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "*",
      policyDecisionId: fixture.policyDecisionId,
      recheckDecisionId: fixture.policyDecisionId,
      grantSha256: await taskAdmissionGrantDigest(fixture.grant),
    });
    expect(verified.admissionEvidence).not.toHaveProperty("admissionGrant");
    expect(JSON.stringify(verified)).not.toContain(fixture.grant);
  });

});
