import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

describe("OrchestratorLedger readiness and integrity diagnostics", () => {
  it("keeps deep SQLite integrity scans off the readiness path", async () => {
    const ledger = ledgerFor("readiness-bounded-check");
    await runInDurableObject(ledger, async instance => {
      const execSpy = vi.spyOn(instance.ctx.storage.sql, "exec");
      const result = instance.ping();

      expect(result.ok).toBe(true);
      expect(result.schemaVersion).toBe(23);
      expect(result.storage.requiredTables).toBe(true);
      expect(result.storage.requiredColumns).toBe(true);
      const migrations = instance.ctx.storage.sql.exec(
        "SELECT version, description FROM orchestrator_schema_migrations WHERE version IN (18, 22) ORDER BY version",
      ).toArray();
      expect(migrations.map(row => row.version)).toEqual([18, 22]);
      expect(migrations[0].description).toContain("Claim Operation ID");
      expect(migrations[1].description).toContain("admitted Task snapshot");
      const receiptColumns = new Set(instance.ctx.storage.sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(row => row.name));
      expect(receiptColumns.has("task_snapshot_json")).toBe(true);
      const taskColumns = new Set(instance.ctx.storage.sql.exec(
        "PRAGMA table_info(orchestrator_tasks)",
      ).toArray().map(row => row.name));
      expect(taskColumns.has("agent_round")).toBe(true);
      const agentRoundMigration = instance.ctx.storage.sql.exec(
        "SELECT description FROM orchestrator_schema_migrations WHERE version = 23",
      ).toArray()[0];
      expect(agentRoundMigration.description).toContain("agentRound independently");
      expect(result.storage).not.toHaveProperty("integrityCheck");
      expect(execSpy.mock.calls.some(([statement]) =>
        String(statement).toLowerCase().includes("quick_check")
      )).toBe(false);

      execSpy.mockRestore();
    });
  });

  it("runs the deep SQLite integrity check only through an explicit diagnostic", async () => {
    const ledger = ledgerFor("explicit-integrity-diagnostic");
    await runInDurableObject(ledger, async instance => {
      const execSpy = vi.spyOn(instance.ctx.storage.sql, "exec");
      const result = instance.checkIntegrity();

      expect(result.ok).toBe(true);
      expect(result.integrityCheck).toBe("ok");
      expect(execSpy.mock.calls.some(([statement]) =>
        String(statement).toLowerCase().includes("quick_check")
      )).toBe(true);

      execSpy.mockRestore();
    });
  });
});


it("owns orchestration persistence without creating Brain Store tables", async () => {
  const ledger = ledgerFor("orchestration-ownership-boundary");
  await runInDurableObject(ledger, async instance => {
    const tables = new Set(instance.ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map(row => row.name));
    expect(tables.has("orchestrator_tasks")).toBe(true);
    expect(tables.has("orchestrator_execution_leases")).toBe(true);
    for (const name of ["knowledge_entities", "knowledge_relationships", "knowledge_tags"]) {
      expect(tables.has(name)).toBe(false);
    }
  });
});
