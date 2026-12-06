import { env } from "cloudflare:workers";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

export const LEASE_TEST_CONTEXT = Object.freeze({
  KEY_SET: JSON.stringify({ test: "a".repeat(64) }),
  TENANT_ID: "tenant-alpha",
  PROJECT_ID: "project-red",
  WORKER_ID: "worker-a",
  SCHEDULER_ID: "orchestrator-scheduler",
});

export function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

export async function createScheduledTask(instance, taskId, now, inputHash) {
  return createTaskWithAdmission(instance, {
    task: {
      taskId,
      tenantId: LEASE_TEST_CONTEXT.TENANT_ID,
      projectId: LEASE_TEST_CONTEXT.PROJECT_ID,
      state: "SCHEDULED",
      version: 1,
      createdAt: now,
      updatedAt: now,
      executorId: LEASE_TEST_CONTEXT.WORKER_ID,
      agentRound: 0,
    },
    idempotencyKey: "idempotency-" + taskId,
    inputHash,
    now,
    workerKeySet: LEASE_TEST_CONTEXT.KEY_SET,
    provisionExecutionStart: true,
  });
}

export async function createLeaseAssertion(
  operation,
  taskId,
  now,
  claimOperationId = "claim-" + (taskId ?? "candidate") + "-" + now,
) {
  return createAgentWorkerAssertion(LEASE_TEST_CONTEXT.KEY_SET, "test", {
    subject: LEASE_TEST_CONTEXT.WORKER_ID,
    operation,
    tenantId: LEASE_TEST_CONTEXT.TENANT_ID,
    projectId: LEASE_TEST_CONTEXT.PROJECT_ID,
    taskId,
    ...(operation === "claimTask" ? { claimOperationId } : {}),
    nowMs: now,
  });
}
