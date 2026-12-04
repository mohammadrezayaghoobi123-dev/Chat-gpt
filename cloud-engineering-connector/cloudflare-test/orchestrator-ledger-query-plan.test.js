import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

describe("OrchestratorLedger tenant/project query plans", () => {
  it("uses a tenant/project/sequence index for bounded audit-head lookup", async () => {
    const ledger = ledgerFor("audit-chain-scope-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT event_hash
         FROM orchestrator_audit_events
         WHERE tenant_id = ? AND project_id = ?
         ORDER BY sequence DESC
         LIMIT 1`,
        "tenant-alpha", "project-red",
      ).toArray();
      const details = plan.map(row => row.detail).join("\n");
      expect(details).toContain("orchestrator_audit_events_by_tenant_project");
      expect(details).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    });
  });

  it("uses a scope-leading index for bounded executor claim-candidate selection", async () => {
    const ledger = ledgerFor("claim-candidate-scope-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT task.task_id
         FROM orchestrator_claim_candidates AS candidate
         INNER JOIN orchestrator_tasks AS task ON task.task_id = candidate.task_id
         WHERE candidate.executor_id = ?
           AND candidate.tenant_id = ?
           AND candidate.project_id = ?
           AND task.tenant_id = ?
           AND task.project_id = ?
         ORDER BY candidate.created_at, candidate.task_id
         LIMIT 1`,
        "worker-a", "tenant-alpha", "project-red", "tenant-alpha", "project-red",
      ).toArray();
      const details = plan.map(row => row.detail).join("\n");
      expect(details).toContain("orchestrator_claim_candidates_by_scope_executor_order");
    });
  });

  it("uses the scope/executor index for both initial and cursor-based bounded legacy backfill batches", async () => {
    const ledger = ledgerFor("claim-candidate-backfill-scope-query-plan");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const initialBatchPlan = sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT task_id, created_at
         FROM orchestrator_tasks
         WHERE tenant_id = ?
           AND project_id = ?
           AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ?
         ORDER BY created_at, task_id
         LIMIT ?`,
        "tenant-alpha", "project-red", "worker-a", 32,
      ).toArray();
      const cursorBatchPlan = sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT task_id, created_at
         FROM orchestrator_tasks
         WHERE tenant_id = ?
           AND project_id = ?
           AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ?
           AND (created_at, task_id) > (?, ?)
         ORDER BY created_at, task_id
         LIMIT ?`,
        "tenant-alpha", "project-red", "worker-a", 0, "", 32,
      ).toArray();

      for (const plan of [initialBatchPlan, cursorBatchPlan]) {
        const details = plan.map(row => row.detail).join("\n");
        expect(details).toContain("orchestrator_tasks_by_scope_executor_created");
        expect(details).toMatch(/tenant_id=\?.*project_id=\?.*<expr>=\?/);
        expect(details).not.toContain("USE TEMP B-TREE FOR ORDER BY");
      }
    });
  });

  it("uses a scope/state/executor-leading index for assigned-task existence probes", async () => {
    const ledger = ledgerFor("claim-assigned-task-existence-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT 1
         FROM orchestrator_tasks
         WHERE tenant_id = ?
           AND project_id = ?
           AND state IN ('SCHEDULED','RUNNING','VERIFYING')
           AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ?
         LIMIT 1`,
        "tenant-alpha", "project-red", "worker-a",
      ).toArray();
      const details = plan.map(row => row.detail).join("\n");
      expect(details).toContain("orchestrator_tasks_by_scope_state_executor_created");
      expect(details).toMatch(/tenant_id=\?.*project_id=\?.*state=\?.*<expr>=\?/);
      expect(details).not.toContain("SCAN orchestrator_tasks");
    });
  });

  it("uses the scope/state prefix for assignee-mismatch existence probes", async () => {
    const ledger = ledgerFor("claim-assignee-mismatch-existence-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT 1
         FROM orchestrator_tasks
         WHERE tenant_id = ?
           AND project_id = ?
           AND state IN ('SCHEDULED','RUNNING','VERIFYING')
         LIMIT 1`,
        "tenant-alpha", "project-red",
      ).toArray();
      const details = plan.map(row => row.detail).join("\n");
      expect(details).toContain("orchestrator_tasks_by_scope_state_executor_created");
      expect(details).toMatch(/tenant_id=\?.*project_id=\?.*state=\?/);
    });
  });

  it("uses the partial scope/expiry Lease index and task primary key for expired-Lease reconciliation probes", async () => {
    const ledger = ledgerFor("claim-reconciliation-existence-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         SELECT 1
         FROM orchestrator_tasks AS task
         INNER JOIN orchestrator_execution_leases AS lease ON lease.task_id = task.task_id
         WHERE task.tenant_id = ?
           AND task.project_id = ?
           AND lease.tenant_id = ?
           AND lease.project_id = ?
           AND task.state IN ('SCHEDULED','RUNNING','VERIFYING')
           AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ?
           AND lease.worker_id IS NOT NULL
           AND lease.lease_until <= ?
           AND (? = 0 OR lease.task_id != ? OR lease.lease_generation != ?)
         LIMIT 1`,
        "tenant-alpha", "project-red", "tenant-alpha", "project-red",
        "worker-a", 1000, 0, "", -1,
      ).toArray();
      const details = plan.map(row => row.detail).join("\n");
      expect(details).toContain("orchestrator_execution_leases_by_scope_expiry_task");
      expect(details).toContain("sqlite_autoindex_orchestrator_tasks_1");
      expect(details).not.toContain("SCAN lease");
      expect(details).not.toContain("SCAN task");
    });
  });

  it("uses the dedicated partial scope/expiry index for a bounded expired-Lease reconciliation probe", async () => {
    const ledger = ledgerFor("claim-reconciliation-bounded-probe-query-plan");
    await runInDurableObject(ledger, async instance => {
      const plan = instance.ctx.storage.sql.exec(
        `EXPLAIN QUERY PLAN
         WITH expired_leases AS (
           SELECT task_id, worker_id, lease_generation
           FROM orchestrator_execution_leases
           WHERE tenant_id = ? AND project_id = ? AND worker_id IS NOT NULL AND lease_until <= ?
           ORDER BY lease_until, task_id
           LIMIT ?
         )
         SELECT task_id FROM expired_leases`,
        "tenant-alpha", "project-red", 1000, 33,
      ).toArray();
      const details = plan.map(row => row.detail).join("\n");
      expect(details).toContain("orchestrator_execution_leases_by_scope_expiry_task");
      expect(details).not.toContain("SCAN orchestrator_execution_leases");
      expect(details).not.toContain("USE TEMP B-TREE FOR ORDER BY");
    });
  });
});
