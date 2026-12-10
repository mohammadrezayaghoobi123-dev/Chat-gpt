import test from "node:test";
import assert from "node:assert/strict";
import {
  createAgentWorkerAssertion,
  verifyWorkerAssertion,
} from "../orchestrator-worker-identity.js";

const keySet = JSON.stringify({ workerA: "a".repeat(64) });
const nowMs = 1_798_761_600_000;
const scope = {
  subject: "orchestrator-ledger",
  role: "agent",
  operation: "claimRegistryOperationOutbox",
  tenantId: "tenant-001",
  projectId: "project-001",
  taskId: "task-001",
  operationId: "operation-001",
  attemptNumber: 1,
  environment: "staging",
  outboxId: "outbox-001",
  claimRequestId: "claim-request-001",
  requestDigest: "d".repeat(64),
  leaseMs: 30_000,
  nowMs,
};

async function issue(overrides = {}) {
  return createAgentWorkerAssertion(keySet, "workerA", { ...scope, ...overrides });
}

test("Registry Outbox claim capability is narrowly scoped and round-trips", async () => {
  const token = await issue();
  const verified = await verifyWorkerAssertion(keySet, token, scope);
  assert.deepEqual(
    {
      tenantId: verified.tenantId,
      projectId: verified.projectId,
      taskId: verified.taskId,
      operationId: verified.operationId,
      attemptNumber: verified.attemptNumber,
      environment: verified.environment,
      outboxId: verified.outboxId,
      claimRequestId: verified.claimRequestId,
      requestDigest: verified.requestDigest,
      leaseMs: verified.leaseMs,
    },
    {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      taskId: scope.taskId,
      operationId: scope.operationId,
      attemptNumber: scope.attemptNumber,
      environment: scope.environment,
      outboxId: scope.outboxId,
      claimRequestId: scope.claimRequestId,
      requestDigest: scope.requestDigest,
      leaseMs: scope.leaseMs,
    },
  );
  assert.equal(Object.isFrozen(verified), true);
});

test("Registry Outbox claim capability rejects tenant, project, task, operation, outbox and digest substitution", async () => {
  const token = await issue();
  const variants = [
    { ...scope, tenantId: "tenant-002" },
    { ...scope, projectId: "project-002" },
    { ...scope, taskId: "task-002" },
    { ...scope, operationId: "operation-002" },
    { ...scope, attemptNumber: 2 },
    { ...scope, environment: "production" },
    { ...scope, outboxId: "outbox-002" },
    { ...scope, requestDigest: "e".repeat(64) },
    { ...scope, claimRequestId: "claim-request-002" },
    { ...scope, leaseMs: 30_001 },
    { ...scope, operation: "claimTask" },
  ];
  for (const expected of variants) {
    await assert.rejects(
      verifyWorkerAssertion(keySet, token, expected),
      error => error.code === "AUTHENTICATED_WORKER_REQUIRED",
    );
  }
});

test("Registry Outbox claim capability rejects missing scope and invalid lease bounds", async () => {
  for (const overrides of [
    { operationId: undefined },
    { attemptNumber: undefined },
    { environment: undefined },
    { outboxId: undefined },
    { claimRequestId: undefined },
    { requestDigest: "not-a-digest" },
    { leaseMs: 999 },
    { leaseMs: 300001 },
    { leaseMs: 1.5 },
  ]) {
    await assert.rejects(
      issue(overrides),
      error => error.code === "AUTHENTICATED_WORKER_REQUIRED",
    );
  }
});

test("Registry Outbox claim capability expires and rejects altered signatures", async () => {
  const token = await issue();
  await assert.rejects(
    verifyWorkerAssertion(keySet, token, { ...scope, nowMs: nowMs + 120_000 }),
    error => error.code === "AUTHENTICATED_WORKER_REQUIRED",
  );
  const parts = token.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  await assert.rejects(
    verifyWorkerAssertion(keySet, parts.join("."), scope),
    error => error.code === "AUTHENTICATED_WORKER_REQUIRED",
  );
});
