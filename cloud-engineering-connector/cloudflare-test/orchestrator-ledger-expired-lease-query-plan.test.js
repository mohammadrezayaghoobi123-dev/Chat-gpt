import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

describe("OrchestratorLedger expired-lease reconciliation query plan", () => {
  it("drives expired-lease existence checks from the scoped partial lease index", async () => {
    const ledger = ledgerFor("expired-lease-reconciliation-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT 1
         FROM orchestrator_execution_leases AS lease
         INNER JOIN orchestrator_tasks AS task ON task.task_id = lease.task_id
         WHERE lease.tenant_id = ?
           AND lease.project_id = ?
           AND lease.worker_id IS NOT NULL
           AND lease.lease_until <= ?
           AND task.tenant_id = ?
           AND task.project_id = ?
           AND task.state IN ('SCHEDULED','RUNNING','VERIFYING')
           AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ?
           AND (? = 0 OR lease.task_id != ? OR lease.lease_generation != ? OR lease.worker_id != ?)
         LIMIT 1`,
        "tenant-alpha", "project-red", 1000,
        "tenant-alpha", "project-red", "worker-a",
        0, "", -1, "",
      ).toArray();

      const details = plan.map(row => row.detail).join("\\n");
      expect(details).toContain("orchestrator_execution_leases_by_scope_expiry_task");
      expect(details).toMatch(/SEARCH lease USING .*orchestrator_execution_leases_by_scope_expiry_task/);
      expect(details).toContain("SEARCH task USING");
      expect(details).not.toContain("SCAN lease");
    });
  });
});
