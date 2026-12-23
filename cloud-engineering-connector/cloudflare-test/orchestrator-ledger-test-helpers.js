import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
  createScheduledWorkerAssertion,
} from "../orchestrator-worker-identity.js";

export function createLedgerWorkerAssertion(keySet, activeKid, expected) {
  if (expected.operation === "renewLease" || expected.operation === "claimTask") {
    return createOrchestratorWorkerAssertion(keySet, activeKid, {
      ...expected,
      subject: "orchestrator-runtime",
    });
  }
  return createAgentWorkerAssertion(keySet, activeKid, expected);
}

export async function createScheduledLedgerTask(instance, {
  keySet, activeKid, task, idempotencyKey, inputHash, now, workerId = "orchestrator-scheduler",
}) {
  instance.env.LEDGER_WORKER_ASSERTION_KEYS = keySet;
  const workerAssertion = await createScheduledWorkerAssertion(keySet, activeKid, {
    subject: workerId,
    role: "system",
    operation: "createTask",
    nowMs: now,
  });
  return instance.createTask({ task, idempotencyKey, inputHash, now, workerId, workerAssertion });
}

export function claimLedgerTask(instance, { task, workerId, workerAssertion, leaseMs, now }) {
  return instance.claimTask({
    taskId: task.taskId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    workerId,
    workerAssertion,
    leaseMs,
    now,
  });
}

export function createLedgerTaskRecord({
  taskId, tenantId = "tenant-alpha", projectId = "project-red", state = "SCHEDULED",
  version = 1, createdAt, updatedAt = createdAt, executorId, agentRound = 0,
}) {
  return {
    taskId,
    tenantId,
    projectId,
    ...(executorId === undefined ? {} : { executorId }),
    state,
    version,
    createdAt,
    updatedAt,
    agentRound,
  };
}

export function createScheduledTaskRecord({
  taskId, tenantId = "tenant-alpha", projectId = "project-red", executorId, now,
}) {
  return createLedgerTaskRecord({
    taskId, tenantId, projectId, executorId, state: "SCHEDULED",
    version: 1, createdAt: now, updatedAt: now, agentRound: 0,
  });
}

export function createTaskLedgerAssertion(keySet, activeKid, task, operation, nowMs) {
  return createLedgerWorkerAssertion(keySet, activeKid, {
    subject: "worker-a",
    operation,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    nowMs,
  });
}

export function createScheduledTaskForTest(
  instance, taskId, keySet, now, inputHash, idempotencyKeyPrefix, options = {},
) {
  const {
    tenantId = "tenant-alpha",
    projectId = "project-red",
    executorId,
    workerId = "orchestrator-scheduler",
    activeKid = "test",
  } = options;
  return createScheduledLedgerTask(instance, {
    keySet,
    activeKid,
    task: createScheduledTaskRecord({ taskId, tenantId, projectId, executorId, now }),
    idempotencyKey: idempotencyKeyPrefix + taskId,
    inputHash,
    now,
    workerId,
  });
}
