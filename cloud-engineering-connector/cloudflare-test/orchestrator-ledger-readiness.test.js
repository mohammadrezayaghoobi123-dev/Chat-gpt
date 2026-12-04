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
      expect(result.schemaVersion).toBe(21);
      expect(result.storage.requiredTables).toBe(true);
      expect(result.storage.reconciliationIndex).toBe(true);
      expect(result.storage).not.toHaveProperty("integrityCheck");
      expect(execSpy.mock.calls.some(([statement]) =>
        String(statement).toLowerCase().includes("quick_check")
      )).toBe(false);

      execSpy.mockRestore();
    });
  });


  it("fails closed when the reconciliation index name exists with an incorrect definition", async () => {
    const ledger = ledgerFor("readiness-v21-wrong-index-definition");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX orchestrator_execution_leases_by_scope_expiry_task");
      sql.exec(
        "CREATE INDEX orchestrator_execution_leases_by_scope_expiry_task " +
          "ON orchestrator_execution_leases(tenant_id, project_id) WHERE worker_id IS NOT NULL"
      );

      const result = instance.ping();
      expect(result.ok).toBe(false);
      expect(result.storage.reconciliationIndex).toBe(false);
    });
  });

  it("rejects a reconciliation index whose partial predicate is broader than the required definition", async () => {
    const ledger = ledgerFor("readiness-v21-broadened-index-predicate");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX orchestrator_execution_leases_by_scope_expiry_task");
      sql.exec(
        "CREATE INDEX orchestrator_execution_leases_by_scope_expiry_task " +
          "ON orchestrator_execution_leases(tenant_id, project_id, lease_until, task_id) " +
          "WHERE worker_id IS NOT NULL OR lease_until >= 0"
      );

      const result = instance.ping();
      expect(result.ok).toBe(false);
      expect(result.storage.reconciliationIndex).toBe(false);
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

  it("applies the v21 reconciliation index migration idempotently and verifies its partial predicate", async () => {
    const ledger = ledgerFor("readiness-v21-idempotent-migration");
    await runInDurableObject(ledger, async instance => {
      instance.ensureSchema();
      instance.ensureSchema();

      const migrationRows = instance.ctx.storage.sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 21",
      ).toArray();
      const indexRows = instance.ctx.storage.sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_execution_leases_by_scope_expiry_task'",
      ).toArray();

      expect(migrationRows).toHaveLength(1);
      expect(indexRows).toHaveLength(1);
      expect(indexRows[0].sql).toContain("WHERE worker_id IS NOT NULL");
      expect(instance.ping().ok).toBe(true);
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


it("initializes TenantDirectory v9 key lifecycle beside Ledger v21", async () => {
  const tenantDirectory = env.TENANT_DIRECTORY.get(
    env.TENANT_DIRECTORY.idFromName("tenant-directory-v9-ledger-v21-integration"),
  );
  await runInDurableObject(tenantDirectory, async instance => {
    instance.ensureSchema();
    const status = instance.ping();
    const sql = instance.ctx.storage.sql;
    const emergencyReplacement = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'",
    ).toArray();
    const keyRotations = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'",
    ).toArray();
    expect(status).toMatchObject({ ok: true, schemaVersion: 9 });
    expect(emergencyReplacement).toHaveLength(1);
    expect(keyRotations).toHaveLength(1);
  });

  const ledger = ledgerFor("tenant-directory-v9-ledger-v21-integration");
  await runInDurableObject(ledger, async instance => {
    expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 21 });
  });
});
