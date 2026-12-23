import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

describe("OrchestratorLedger mutation authority boundary", () => {
  it("rejects a correctly scoped Agent assertion before renewing a Task lease", async () => {
    const ledger = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("agent-cannot-renew-ledger-lease"),
    );

    await runInDurableObject(ledger, async instance => {
      const now = Date.now();
      const keySet = JSON.stringify({ test: "7".repeat(64) });
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = keySet;
      const sql = instance.ctx.storage.sql;
      const task = {
        taskId: "authority-boundary-task",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        executorId: "worker-a",
        agentRound: 0,
        state: "RUNNING",
        version: 1,
        createdAt: now - 100,
        updatedAt: now - 50,
      };

      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        task.taskId, "authority-boundary-idem", "d".repeat(64), task.state, task.version,
        JSON.stringify(task), task.createdAt, task.updatedAt, task.tenantId, task.projectId,
      );
      sql.exec(
        "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, ?)",
        task.taskId, "worker-a", now + 10_000, now - 40, task.tenantId, task.projectId,
      );

      const agentAssertion = await createAgentWorkerAssertion(keySet, "test", {
        subject: "worker-a",
        operation: "renewLease",
        tenantId: task.tenantId,
        projectId: task.projectId,
        taskId: task.taskId,
        nowMs: now,
      });

      const result = await instance.renewLease({
        taskId: task.taskId,
        tenantId: task.tenantId,
        projectId: task.projectId,
        workerId: "worker-a",
        workerAssertion: agentAssertion,
        leaseGeneration: 1,
        leaseMs: 20_000,
        now,
      });

      expect(result.renewed).toBe(false);
      expect(result.reason).toBe("ORCHESTRATOR_REQUIRED");
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        task.taskId,
      ).one()).toEqual({
        worker_id: "worker-a",
        lease_generation: 1,
        lease_until: now + 10_000,
      });
    });
  });
});
