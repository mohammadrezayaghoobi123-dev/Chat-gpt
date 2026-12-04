import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isReconciliationBlocked } from "../orchestrator-reconciliation-probe.js";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function seedExpiredLeases(sql, { count, tenantId = "tenant-alpha", projectId = "project-red", executorId = "worker-other" }) {
  for (let index = 0; index < count; index += 1) {
    const taskId = `task-${tenantId}-${index}`;
    sql.exec(
      "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, 'RUNNING', 1, ?, 1, 1, ?, ?)",
      taskId,
      `idempotency-${tenantId}-${index}`,
      "a".repeat(64),
      JSON.stringify({ executorId }),
      tenantId,
      projectId,
    );
    sql.exec(
      "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id, start_reservation_id, execution_permit_jti) VALUES (?, ?, 1, 1000, 1, ?, ?, NULL, NULL)",
      taskId,
      "previous-worker",
      tenantId,
      projectId,
    );
  }
}

describe("bounded expired-Lease reconciliation probe", () => {
  it("fails closed when the scoped expired-Lease set exceeds the 32-row bound", async () => {
    const ledger = ledgerFor("reconciliation-probe-overflow");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      seedExpiredLeases(sql, { count: 33 });

      expect(isReconciliationBlocked(sql, {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "worker-a",
        now: 1001,
      })).toBe(true);
    });
  });

  it("does not fail closed at the overflow threshold when all 32 rows are unrelated to the claimant", async () => {
    const ledger = ledgerFor("reconciliation-probe-within-bound");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      seedExpiredLeases(sql, { count: 32 });

      expect(isReconciliationBlocked(sql, {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "worker-a",
        now: 1001,
      })).toBe(false);
    });
  });

  it("does not inspect or block on expired Leases belonging to another tenant", async () => {
    const ledger = ledgerFor("reconciliation-probe-tenant-isolation");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      seedExpiredLeases(sql, { count: 33, tenantId: "tenant-beta" });

      expect(isReconciliationBlocked(sql, {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "worker-a",
        now: 1001,
      })).toBe(false);
    });
  });
});
