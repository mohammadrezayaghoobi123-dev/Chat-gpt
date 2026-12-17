import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const WORKER_KEYS = JSON.stringify({ test: "a".repeat(64) });

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function makeTask(taskId) {
  const now = Date.now();
  return {
    task: {
      taskId,
      tenantId: "tenant-read-state",
      projectId: "project-read-state",
      state: "SCHEDULED",
      version: 1,
      createdAt: now,
      updatedAt: now,
      executorId: "worker-read-state",
      agentRound: 0,
    },
    now,
  };
}

async function makeReadAssertion(task, { tenantId = task.tenantId, projectId = task.projectId, workerId = "worker-read-state" } = {}) {
  return createAgentWorkerAssertion(WORKER_KEYS, "test", {
    subject: workerId,
    operation: "readExecutionState",
    tenantId,
    projectId,
    taskId: task.taskId,
    nowMs: Date.now(),
  });
}

async function admit(instance, task, now) {
  return createTaskWithAdmission(instance, {
    task,
    idempotencyKey: "idempotency-" + task.taskId,
    inputHash: "b".repeat(64),
    workerKeySet: WORKER_KEYS,
    now,
  });
}

describe("OrchestratorLedger immutable Admission Snapshot and execution-state read", () => {
  it("returns the admitted Task snapshot, immutable Receipt and scoped Lease state", async () => {
    const { task, now } = makeTask("task-read-state-" + crypto.randomUUID());
    const ledger = ledgerFor("read-state-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      const created = await admit(instance, task, now);
      expect(created.created).toBe(true);
      expect(instance.ping().schemaVersion).toBe(32);
      expect(instance.ping().storage.admissionSnapshotIntegrity).toBe(true);

      const token = await makeReadAssertion(task);
      const result = await instance.readExecutionState({
        workerId: "worker-read-state",
        workerAssertion: token,
        taskId: task.taskId,
        tenantId: task.tenantId,
        projectId: task.projectId,
        now: Date.now(),
      });
      expect(result.ok).toBe(true);
      expect(result.admissionSnapshot.task).toEqual(task);
      expect(result.admissionSnapshot.digest).toBe(result.admissionReceipt.taskDigest);
      expect(result.task.state).toBe("SCHEDULED");
      expect(result.lease).toBeNull();
    });
  });

  it("fails closed for cross-scope reads and rejects replay of a consumed read assertion", async () => {
    const { task, now } = makeTask("task-read-state-scope-" + crypto.randomUUID());
    const ledger = ledgerFor("read-state-scope-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      expect((await admit(instance, task, now)).created).toBe(true);

      const crossScopeToken = await makeReadAssertion(task, {
        tenantId: "tenant-other",
        projectId: "project-other",
      });
      const crossScope = await instance.readExecutionState({
        workerId: "worker-read-state",
        workerAssertion: crossScopeToken,
        taskId: task.taskId,
        tenantId: "tenant-other",
        projectId: "project-other",
        now: Date.now(),
      });
      expect(crossScope).toEqual({ ok: false, reason: "TASK_NOT_FOUND" });

      const token = await makeReadAssertion(task);
      const args = {
        workerId: "worker-read-state",
        workerAssertion: token,
        taskId: task.taskId,
        tenantId: task.tenantId,
        projectId: task.projectId,
        now: Date.now(),
      };
      expect((await instance.readExecutionState(args)).ok).toBe(true);
      expect(await instance.readExecutionState(args)).toEqual({
        ok: false,
        reason: "AUTHENTICATED_WORKER_REQUIRED",
      });
    });
  });
  it("rejects a validly signed Worker who is not the Task's assigned executor", async () => {
    const { task, now } = makeTask("task-read-state-assignee-" + crypto.randomUUID());
    const ledger = ledgerFor("read-state-assignee-" + crypto.randomUUID());
    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = WORKER_KEYS;
      expect((await admit(instance, task, now)).created).toBe(true);
      const token = await makeReadAssertion(task, { workerId: "worker-not-assigned" });
      const result = await instance.readExecutionState({
        workerId: "worker-not-assigned",
        workerAssertion: token,
        taskId: task.taskId,
        tenantId: task.tenantId,
        projectId: task.projectId,
        now: Date.now(),
      });
      expect(result).toEqual({ ok: false, reason: "WORKER_NOT_ASSIGNED_TO_TASK" });
    });
  });

});
