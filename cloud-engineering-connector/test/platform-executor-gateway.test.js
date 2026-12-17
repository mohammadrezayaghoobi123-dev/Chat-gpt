import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../worker.js";
import { canonicalJson } from "../orchestrator-protocol.js";
import { verifyWorkerAssertion } from "../orchestrator-worker-identity.js";

const SECRET = "A".repeat(43);
const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const WORKER_ID = "executor-primary";
const TENANT_ID = "tenant-alpha";
const PROJECT_ID = "project-red";
const TASK_ID = "task-001";
const CLAIM_OPERATION_ID = "claim-operation-001";
const digest = value => createHash("sha256").update(value).digest("hex");

function makeEnv({ status = "active", rateLimit = async () => ({ success: true }), ledger = {} } = {}) {
  const calls = [];
  const ledgerNames = [];
  const rateLimitKeys = [];
  const stub = {
    async claimTask(input) {
      calls.push(["claimTask", input]);
      const now = Date.now();
      return {
        claimed: true, replay: false, workerId: input.workerId,
        task: {
          taskId: TASK_ID, tenantId: TENANT_ID, projectId: PROJECT_ID,
          state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
          agentRound: 0, executorId: WORKER_ID,
        },
        admissionReceipt: {
          principalId: "private-principal", membershipId: "private-membership",
          policyDecisionId: "private-policy-decision",
        },
        leaseGeneration: 3, leaseUntil: now + 30_000,
        startReservationId: "reservation-001", executionPermitJti: "esp-test-001",
        claimOperationId: input.claimOperationId, reconciliationRequired: false,
      };
    },
    async renewLease(input) {
      calls.push(["renewLease", input]);
      return { renewed: true, leaseGeneration: input.leaseGeneration, leaseUntil: Date.now() + input.leaseMs };
    },
    async releaseLease(input) {
      calls.push(["releaseLease", input]);
      return { released: true, leaseGeneration: input.leaseGeneration };
    },
    async readExecutionState(input) {
      calls.push(["readExecutionState", input]);
      const now = Date.now();
      return {
        read: true,
        workerId: input.workerId,
        task: {
          taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
          state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
          executorId: input.workerId, agentRound: 0,
        },
        lease: {
          leaseGeneration: 3, leaseUntil: now + 30_000,
          startReservationId: "reservation-001", executionPermitJti: "esp-test-001",
        },
        leaseCurrent: true,
        observedAt: now,
      };
    },
    async transitionTask(input) {
      calls.push(["transitionTask", input]);
      const now = Date.now();
      return {
        updated: true,
        task: {
          taskId: input.taskId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          state: input.nextState,
          version: input.expectedVersion + 1,
          createdAt: now,
          updatedAt: now,
          executorId: WORKER_ID,
          agentRound: 0,
        },
        outbox: null,
      };
    },
    ...ledger,
  };
  const env = {
    EXECUTOR_CREDENTIALS: canonicalJson({
      "executor-kid": {
        workerId: WORKER_ID,
        status,
        credentialSha256: digest(SECRET),
      },
    }),
    LEDGER_WORKER_ASSERTION_KEYS: KEY_SET,
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "test",
    ORCHESTRATOR_LEDGER: {
      idFromName: name => {
        ledgerNames.push(name);
        return name;
      },
      get: name => {
        assert.equal(name, ledgerNames.at(-1));
        return stub;
      },
    },
    MCP_RATE_LIMITER: {
      limit: async input => {
        rateLimitKeys.push(input.key);
        return rateLimit(input);
      },
    },
  };
  return { env, calls, ledgerNames, rateLimitKeys };
}


function ledgerTaskProjection(input, { state, version, now, extra = {} }) {
  return {
    taskId: input.taskId,
    tenantId: input.tenantId ?? TENANT_ID,
    projectId: input.projectId ?? PROJECT_ID,
    state,
    version,
    createdAt: now,
    updatedAt: now,
    executorId: WORKER_ID,
    agentRound: 0,
    ...extra,
  };
}

function ledgerClaimProjection(input, { taskId = input.taskId, leaseUntil }) {
  const now = Date.now();
  return {
    claimed: true,
    workerId: input.workerId,
    claimOperationId: input.claimOperationId,
    task: ledgerTaskProjection(
      { taskId, tenantId: TENANT_ID, projectId: PROJECT_ID },
      { state: "SCHEDULED", version: 1, now },
    ),
    admissionReceipt: { receiptId: "receipt-001" },
    leaseGeneration: 3,
    leaseUntil,
    startReservationId: "reservation-001",
    executionPermitJti: "esp-test-001",
    reconciliationRequired: false,
  };
}

function transitionRequestBody(overrides = {}) {
  return {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    expectedVersion: 1,
    expectedState: "SCHEDULED",
    nextState: "RUNNING",
    evidence: {},
    ...overrides,
  };
}

async function expectProjectionUnavailable(response) {
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" });
}

function request(path, body, authorization = "Bearer oec1.executor-kid." + SECRET) {
  return new Request("https://connector.example" + path, {
    method: "POST",
    headers: {
      authorization,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

test("Executor Ledger Durable Object is selected by Tenant ID, not a global singleton", async () => {
  const { env, ledgerNames } = makeEnv({
    ledger: {
      async readExecutionState() {
        return { read: false, reason: "NOT_FOUND" };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: "tenant-beta",
    projectId: PROJECT_ID,
    taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { read: false, reason: "NOT_FOUND" });
  assert.deepEqual(ledgerNames, ["tenant-beta"]);
});

test("Executor claim authenticates per-worker credential and mints a scope-bound Ledger assertion", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const body = await response.json();
  assert.equal(body.claimed, true);
  assert.equal(body.workerId, WORKER_ID);
  assert.equal(Object.prototype.hasOwnProperty.call(body, "admissionReceipt"), false);
  assert.equal(JSON.stringify(body).includes("private-principal"), false);
  assert.equal(JSON.stringify(body).includes("private-membership"), false);
  assert.equal(JSON.stringify(body).includes("private-policy-decision"), false);
  assert.deepEqual(Object.keys(body.task).sort(), [
    "agentRound", "createdAt", "executorId", "projectId", "state",
    "taskId", "tenantId", "updatedAt", "version",
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "claimTask");
  assert.equal(calls[0][1].workerId, WORKER_ID);
  assert.equal(calls[0][1].tenantId, TENANT_ID);
  assert.equal(calls[0][1].projectId, PROJECT_ID);
  assert.equal(calls[0][1].claimOperationId, CLAIM_OPERATION_ID);
  assert.equal(typeof calls[0][1].workerAssertion, "string");
  const verified = await verifyWorkerAssertion(KEY_SET, calls[0][1].workerAssertion, {
    subject: WORKER_ID,
    role: "agent",
    operation: "claimTask",
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    nowMs: Date.now(),
  });
  assert.equal(verified.subject, WORKER_ID);
});

test("Executor discovery claim projects the Ledger-selected Task without a requested taskId", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const body = await response.json();
  assert.equal(body.claimed, true);
  assert.equal(body.task.taskId, TASK_ID);
  assert.equal(body.task.tenantId, TENANT_ID);
  assert.equal(body.task.projectId, PROJECT_ID);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "claimTask");
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0][1], "taskId"), false);
  assert.equal(calls[0][1].tenantId, TENANT_ID);
  assert.equal(calls[0][1].projectId, PROJECT_ID);
});

test("Executor claim preserves the legacy zero default when Task JSON omits agentRound", async () => {
  const { env } = makeEnv({
    ledger: {
      async claimTask(input) {
        const now = Date.now();
        return {
          claimed: true, workerId: input.workerId,
          task: {
            taskId: TASK_ID, tenantId: TENANT_ID, projectId: PROJECT_ID,
            state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
            executorId: WORKER_ID,
          },
          admissionReceipt: { principalId: "private-principal" },
          leaseGeneration: 3, leaseUntil: now + 30_000,
          startReservationId: "reservation-legacy", executionPermitJti: "esp-legacy",
          claimOperationId: input.claimOperationId, reconciliationRequired: false,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID, leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const body = await response.json();
  assert.equal(body.task.agentRound, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(body, "admissionReceipt"), false);
});

test("Executor identity cannot be selected by request body", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
    workerId: "attacker-worker",
  }), env);
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
});

test("shared MCP bearer is not an Executor credential", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request(
    "/v1/executor/claim",
    { tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID, claimOperationId: CLAIM_OPERATION_ID, leaseMs: 30_000 },
    "Bearer xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  ), env);
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test("drain-only Executor credential cannot claim new work", async () => {
  const { env, calls } = makeEnv({ status: "drain_only" });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("Executor lease renewal is fenced by the server-mapped worker identity", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/renew", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.renewed, true);
  assert.equal(result.leaseGeneration, 3);
  assert.ok(Number.isSafeInteger(result.leaseUntil));
  assert.equal(calls[0][0], "renewLease");
  assert.equal(calls[0][1].workerId, WORKER_ID);
  assert.equal(calls[0][1].leaseGeneration, 3);
});

test("Executor cannot transition a Task directly to COMPLETED", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/transition", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    expectedVersion: 2,
    expectedState: "RUNNING",
    nextState: "COMPLETED",
    evidence: { resultDigest: "b".repeat(64) },
  }), env);
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("unauthenticated Executor cannot probe the VERIFYING verifier gate", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/transition", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    expectedVersion: 2,
    expectedState: "RUNNING",
    nextState: "VERIFYING",
    evidence: { resultDigest: "b".repeat(64), artifactRefs: ["artifact://result-1"] },
  }, "Bearer invalid"), env);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "EXECUTOR_AUTHENTICATION_REQUIRED" });
  assert.equal(calls.length, 0);
});

test("VERIFYING fails closed until an independent artifact manifest verifier is configured", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/transition", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    expectedVersion: 2,
    expectedState: "RUNNING",
    nextState: "VERIFYING",
    evidence: { resultDigest: "b".repeat(64), artifactRefs: ["artifact://result-1"] },
  }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "ARTIFACT_VERIFICATION_UNAVAILABLE" });
  assert.equal(calls.length, 0, "Ledger must not receive an unverified VERIFYING transition");
});

test("VERIFYING fails closed without requiring a caller-supplied digest", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/transition", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    expectedVersion: 2,
    expectedState: "RUNNING",
    nextState: "VERIFYING",
    evidence: {},
  }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "ARTIFACT_VERIFICATION_UNAVAILABLE" });
  assert.equal(calls.length, 0);
});

test("VERIFYING rejects a digest without a durable artifact reference", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/transition", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    expectedVersion: 2,
    expectedState: "RUNNING",
    nextState: "VERIFYING",
    evidence: { resultDigest: "b".repeat(64) },
  }), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "ARTIFACT_VERIFICATION_UNAVAILABLE" });
  assert.equal(calls.length, 0);
});

test("Executor rate limiting enforces aggregate worker and tenant-scoped buckets", async () => {
  const { env, calls, rateLimitKeys } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(rateLimitKeys, [
    "executor:" + WORKER_ID,
    "executor:" + WORKER_ID + ":tenant:" + TENANT_ID,
  ]);
  assert.equal(calls.length, 1);
});

test("Tenant rate limit rejection occurs before Ledger access", async () => {
  const { env, calls, rateLimitKeys } = makeEnv({
    rateLimit: async ({ key }) => ({ success: !key.endsWith(":tenant:" + TENANT_ID) }),
  });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: "EXECUTOR_RATE_LIMITED" });
  assert.equal(rateLimitKeys.length, 2);
  assert.equal(calls.length, 0);
});

test("Executor rate limiting fails closed", async () => {
  const { env, calls } = makeEnv({ rateLimit: async () => { throw new Error("unavailable"); } });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  assert.equal(response.status, 503);
  assert.equal(calls.length, 0);
});


test("Executor state reads are authenticated, scoped and Ledger-owned", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.read, true);
  assert.equal(result.workerId, WORKER_ID);
  assert.equal(calls[0][0], "readExecutionState");
  const verified = await verifyWorkerAssertion(KEY_SET, calls[0][1].workerAssertion, {
    subject: WORKER_ID,
    role: "agent",
    operation: "readExecutionState",
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    nowMs: Date.now(),
  });
  assert.equal(verified.operation, "readExecutionState");
});

test("Executor state projection rejects unknown Ledger failure reasons", async () => {
  const { env } = makeEnv({
    ledger: {
      async readExecutionState() {
        return { read: false, reason: "PRIVATE_INTERNAL_DIAGNOSTIC" };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor state failure responses do not forward Ledger-internal fields", async () => {
  const { env } = makeEnv({
    ledger: {
      async readExecutionState() {
        return {
          read: false,
          reason: "NOT_FOUND",
          admissionReceipt: { principalId: "private-principal" },
          internalDebug: "must-not-cross-boundary",
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { read: false, reason: "NOT_FOUND" });
});

test("Executor state response allowlists Lease fields and never forwards internal Admission Receipt data", async () => {
  const internalReceipt = {
    principalId: "principal-private",
    membershipId: "membership-private",
    policyDecisionId: "policy-private",
    grantDigest: "f".repeat(64),
  };
  const { env } = makeEnv({
    ledger: {
      async readExecutionState(input) {
        return {
          read: true,
          workerId: input.workerId,
          task: {
            taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
            state: "SCHEDULED", version: 1, createdAt: Date.now(), updatedAt: Date.now(),
            executorId: input.workerId, agentRound: 0,
          },
          lease: {
            leaseGeneration: 3,
            leaseUntil: Date.now() + 30_000,
            startReservationId: "reservation-001",
            executionPermitJti: "esp-test-001",
          },
          leaseCurrent: true,
          observedAt: Date.now(),
          admissionReceipt: internalReceipt,
          internalDebug: "must-not-cross-boundary",
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), [
    "lease", "leaseCurrent", "observedAt", "projectionVersion", "read", "task", "workerId",
  ]);
  assert.equal(result.projectionVersion, 1);
  assert.deepEqual(result.task, {
    taskId: TASK_ID,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    state: "SCHEDULED",
    version: 1,
    createdAt: result.task.createdAt,
    updatedAt: result.task.updatedAt,
    agentRound: 0,
    executorId: WORKER_ID,
  });
  assert.deepEqual(Object.keys(result.lease).sort(), [
    "executionPermitJti", "leaseGeneration", "leaseUntil", "startReservationId",
  ]);
  const serialized = JSON.stringify(result);
  for (const value of Object.values(internalReceipt)) assert.equal(serialized.includes(value), false);
  assert.equal(serialized.includes("must-not-cross-boundary"), false);
});

test("Executor state projection rejects unknown Task states", async () => {
  const { env } = makeEnv({
    ledger: {
      async readExecutionState(input) {
        const now = Date.now();
        return {
          read: true,
          workerId: input.workerId,
          task: {
            taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
            state: "UNKNOWN_STATE", version: 1, createdAt: now, updatedAt: now,
            executorId: input.workerId, agentRound: 0,
          },
          lease: null, leaseCurrent: false, observedAt: now,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor state projection rejects inherited and accessor-backed Task data", async () => {
  const now = Date.now();
  const inheritedTask = Object.assign(Object.create({ internalSecret: "inherited" }), {
    taskId: TASK_ID, tenantId: TENANT_ID, projectId: PROJECT_ID,
    state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
    executorId: WORKER_ID, agentRound: 0,
  });
  const accessorTask = {
    taskId: TASK_ID, tenantId: TENANT_ID, projectId: PROJECT_ID,
    get state() { return "SCHEDULED"; },
    version: 1, createdAt: now, updatedAt: now,
    executorId: WORKER_ID, agentRound: 0,
  };
  for (const task of [inheritedTask, accessorTask]) {
    const { env } = makeEnv({
      ledger: {
        async readExecutionState(input) {
          return {
            read: true, workerId: input.workerId, task,
            lease: null, leaseCurrent: false, observedAt: now,
          };
        },
      },
    });
    const response = await worker.fetch(request("/v1/executor/state", {
      tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
    }), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" });
  }
});

test("Executor state projection fails closed on unknown Task fields without disclosing execution payloads", async () => {
  const payload = "private-execution-payload-do-not-return";
  const { env } = makeEnv({
    ledger: {
      async readExecutionState(input) {
        const now = Date.now();
        return {
          read: true,
          workerId: input.workerId,
          task: {
            taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
            state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
            executorId: input.workerId, agentRound: 0,
            executionPayload: payload,
          },
          lease: null,
          leaseCurrent: false,
          observedAt: now,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 503);
  const responseBody = await response.text();
  assert.deepEqual(JSON.parse(responseBody), { error: "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" });
  assert.equal(responseBody.includes(payload), false);
});

test("Executor state projection rejects cross-scope and assignee-mismatched Task records", async () => {
  for (const taskOverrides of [
    { tenantId: "tenant-foreign" },
    { executorId: "executor-foreign" },
    { executorId: "executor-foreign", assignedAgentId: WORKER_ID },
  ]) {
    const { env } = makeEnv({
      ledger: {
        async readExecutionState(input) {
          const now = Date.now();
          return {
            read: true,
            workerId: input.workerId,
            task: {
              taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
              state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
              executorId: input.workerId, agentRound: 0, ...taskOverrides,
            },
            lease: null, leaseCurrent: false, observedAt: now,
          };
        },
      },
    });
    const response = await worker.fetch(request("/v1/executor/state", {
      tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
    }), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" });
  }
});

test("Executor state projection rejects unknown Lease fields", async () => {
  const { env } = makeEnv({
    ledger: {
      async readExecutionState(input) {
        const now = Date.now();
        return {
          read: true,
          workerId: input.workerId,
          task: {
            taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
            state: "SCHEDULED", version: 1, createdAt: now, updatedAt: now,
            executorId: input.workerId, agentRound: 0,
          },
          lease: {
            leaseGeneration: 1, leaseUntil: now + 10_000,
            startReservationId: "reservation-001", executionPermitJti: "permit-001",
            internalLeaseSecret: "must-not-cross-boundary",
          },
          leaseCurrent: true, observedAt: now,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID, projectId: PROJECT_ID, taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 503);
  const responseBody = await response.text();
  assert.deepEqual(JSON.parse(responseBody), { error: "EXECUTOR_TASK_PROJECTION_UNAVAILABLE" });
  assert.equal(responseBody.includes("must-not-cross-boundary"), false);
});

test("revoked Executor credentials cannot read or mutate Ledger state", async () => {
  const { env, calls } = makeEnv({ status: "revoked" });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});


test("Executor may start an assigned Task under its current Lease generation", async () => {
  const { env, calls } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/transition", {
    ...transitionRequestBody(),
  }), env);
  assert.equal(response.status, 200);
  assert.equal(calls[0][0], "transitionTask");
  assert.equal(calls[0][1].expectedState, "SCHEDULED");
  assert.equal(calls[0][1].nextState, "RUNNING");
});

test("Executor transition response exposes only the versioned Task projection", async () => {
  const now = Date.now();
  const { env } = makeEnv({
    ledger: {
      async transitionTask(input) {
        return {
          updated: true,
          task: ledgerTaskProjection(input, {
            state: input.nextState,
            version: input.expectedVersion + 1,
            now,
            extra: {
              admissionReceipt: { principalId: "private-principal", membershipId: "private-membership" },
              internalPolicyDecision: "ALLOW",
              opaqueExecutionPayload: { secret: "must-not-leak" },
            },
          }),
          outbox: null,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/transition", {
    ...transitionRequestBody(),
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor transition rejects unknown Ledger failure reason codes", async () => {
  const { env } = makeEnv({
    ledger: {
      async transitionTask() {
        return { updated: false, reason: "INTERNAL_SQLITE_SCHEMA_CORRUPTION" };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/transition", {
    ...transitionRequestBody(),
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor state projection defaults a missing legacy agentRound to zero", async () => {
  const { env } = makeEnv({
    ledger: {
      async readExecutionState(input) {
        const now = Date.now();
        return {
          read: true,
          workerId: input.workerId,
          task: {
            taskId: input.taskId,
            tenantId: input.tenantId,
            projectId: input.projectId,
            state: "SCHEDULED",
            version: 1,
            createdAt: now,
            updatedAt: now,
            executorId: input.workerId,
          },
          lease: null,
          leaseCurrent: false,
          observedAt: now,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
  }), env);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.task.agentRound, 0);
});

test("Executor state projection rejects explicit null agentRound", async () => {
  const { env } = makeEnv({
    ledger: {
      async readExecutionState(input) {
        const now = Date.now();
        return {
          read: true,
          workerId: input.workerId,
          task: {
            taskId: input.taskId,
            tenantId: input.tenantId,
            projectId: input.projectId,
            state: "SCHEDULED",
            version: 1,
            createdAt: now,
            updatedAt: now,
            executorId: input.workerId,
            agentRound: null,
          },
          lease: null,
          leaseCurrent: false,
          observedAt: now,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/state", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor claim rejects unknown Ledger failure reason codes", async () => {
  const { env } = makeEnv({
    ledger: {
      async claimTask() {
        return { claimed: false, reason: "INTERNAL_SQLITE_SCHEMA_CORRUPTION" };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor lease renewal rejects unprojected Ledger fields", async () => {
  const { env } = makeEnv({
    ledger: {
      async renewLease() {
        return {
          renewed: true,
          leaseGeneration: 3,
          leaseUntil: Date.now() + 30_000,
          internalTaskJson: "{private}",
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/renew", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    leaseMs: 30_000,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor lease release projects the exact Ledger success contract", async () => {
  const { env } = makeEnv();
  const response = await worker.fetch(request("/v1/executor/release", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { released: true, leaseGeneration: 3 });
});

test("Executor lease release rejects unprojected Ledger fields", async () => {
  const { env } = makeEnv({
    ledger: {
      async releaseLease() {
        return {
          released: true,
          leaseGeneration: 3,
          internalTaskJson: "{private}",
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/release", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor claim rejects a Ledger Task different from the requested Task", async () => {
  const { env } = makeEnv({
    ledger: {
      async claimTask(input) {
        const now = Date.now();
        return {
          ...ledgerClaimProjection(input, { taskId: "task-other", leaseUntil: now + 30_000 }),
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor claim rejects an already expired Lease", async () => {
  const { env } = makeEnv({
    ledger: {
      async claimTask(input) {
        const now = Date.now();
        return {
          ...ledgerClaimProjection(input, { leaseUntil: now - 1 }),
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/claim", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    claimOperationId: CLAIM_OPERATION_ID,
    leaseMs: 30_000,
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor transition rejects a Ledger Task state or version that differs from the request", async () => {
  const { env } = makeEnv({
    ledger: {
      async transitionTask(input) {
        const now = Date.now();
        return {
          updated: true,
          outbox: null,
          task: ledgerTaskProjection(input, {
            state: "FAILED",
            version: input.expectedVersion + 7,
            now,
          }),
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/transition", {
    ...transitionRequestBody(),
  }), env);
  await expectProjectionUnavailable(response);
});

test("Executor lease renewal rejects an expired Lease returned by Ledger", async () => {
  const { env } = makeEnv({
    ledger: {
      async renewLease(input) {
        return {
          renewed: true,
          leaseGeneration: input.leaseGeneration,
          leaseUntil: Date.now() - 1,
        };
      },
    },
  });
  const response = await worker.fetch(request("/v1/executor/renew", {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    leaseGeneration: 3,
    leaseMs: 30_000,
  }), env);
  await expectProjectionUnavailable(response);
});


test("Executor credential configuration rejects missing and unknown fields", async () => {
  for (const mutate of [
    entry => { delete entry.workerId; },
    entry => { entry.unexpected = "must-not-be-accepted"; },
  ]) {
    const { env, calls } = makeEnv();
    const credentials = JSON.parse(env.EXECUTOR_CREDENTIALS);
    mutate(credentials["executor-kid"]);
    env.EXECUTOR_CREDENTIALS = canonicalJson(credentials);
    const response = await worker.fetch(request("/v1/executor/claim", {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      claimOperationId: CLAIM_OPERATION_ID,
      leaseMs: 30_000,
    }), env);
    assert.equal(response.status, 503);
    assert.equal(calls.length, 0);
  }
});
