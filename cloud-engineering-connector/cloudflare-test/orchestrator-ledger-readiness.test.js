import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

it("applies schema v25 acceptance-contract storage idempotently and rejects replacement", async () => {
  const ledger = ledgerFor("readiness-v25-acceptance-contract-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();
    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 25",
    ).toArray();
    const tableRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_task_acceptance_contracts'",
    ).toArray();
    const triggerRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_task_acceptance_contracts_immutable'," +
        "'orchestrator_task_acceptance_contracts_no_delete'," +
        "'orchestrator_task_acceptance_contracts_no_replace')",
    ).toArray();
    const columns = new Set(sql.exec(
      "PRAGMA table_info(orchestrator_completion_review_requests)",
    ).toArray().map(column => column.name));

    expect(migrationRows).toHaveLength(1);
    expect(tableRows).toHaveLength(1);
    expect(triggerRows).toHaveLength(3);
    expect([
      "acceptance_contract_version", "acceptance_contract_json", "acceptance_contract_digest",
    ].every(column => columns.has(column))).toBe(true);

    const now = Date.now();
    const taskId = "readiness-acceptance-contract-task";
    const contract = {
      version: "acceptance-v1",
      criteria: [{ criterionId: "verify-commit-provenance" }],
    };
    sql.exec(
      "INSERT INTO orchestrator_tasks " +
        "(task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) " +
        "VALUES (?, ?, ?, 'SCHEDULED', 1, ?, ?, ?, ?, ?)",
      taskId, "readiness-acceptance-contract-idempotency", "a".repeat(64),
      JSON.stringify({ taskId, tenantId: "tenant-readiness", projectId: "project-readiness", acceptanceContract: contract }),
      now, now, "tenant-readiness", "project-readiness",
    );
    const contractJson = JSON.stringify(contract);
    sql.exec(
      "INSERT INTO orchestrator_task_acceptance_contracts " +
        "(task_id, tenant_id, project_id, contract_version, contract_json, contract_digest, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      taskId, "tenant-readiness", "project-readiness", "acceptance-v1", contractJson, "b".repeat(64), now,
    );
    const before = sql.exec(
      "SELECT * FROM orchestrator_task_acceptance_contracts WHERE task_id = ?",
      taskId,
    ).one();

    expect(() => sql.exec(
      "UPDATE orchestrator_task_acceptance_contracts SET contract_version = 'acceptance-v2' WHERE task_id = ?",
      taskId,
    )).toThrow();
    expect(() => sql.exec(
      "DELETE FROM orchestrator_task_acceptance_contracts WHERE task_id = ?",
      taskId,
    )).toThrow();
    expect(() => sql.exec(
      "INSERT OR REPLACE INTO orchestrator_task_acceptance_contracts " +
        "(task_id, tenant_id, project_id, contract_version, contract_json, contract_digest, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      taskId, "tenant-readiness", "project-readiness", "acceptance-v2", contractJson, "c".repeat(64), now,
    )).toThrow();
    expect(sql.exec(
      "SELECT * FROM orchestrator_task_acceptance_contracts WHERE task_id = ?",
      taskId,
    ).one()).toEqual(before);
    expect(instance.ping()).toMatchObject({
      ok: true,
      schemaVersion: 25,
      storage: {
        completionReviewAcceptanceContracts: true,
        completionReviewAcceptanceContractColumns: true,
      },
    });
  });
});

describe("OrchestratorLedger readiness and integrity diagnostics", () => {
  it("keeps deep SQLite integrity scans off the readiness path", async () => {
    const ledger = ledgerFor("readiness-bounded-check");
    await runInDurableObject(ledger, async instance => {
      const execSpy = vi.spyOn(instance.ctx.storage.sql, "exec");
      const result = instance.ping();

      expect(result.ok).toBe(true);
      expect(result.schemaVersion).toBe(25);
      expect(result.storage.requiredTables).toBe(true);
      expect(result.storage.completionReviewChallengeNonce).toBe(true);
      expect(result.storage.completionReviewReceipts).toBe(true);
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


it("applies the v22 completion-review request migration idempotently and exposes its immutable table", async () => {
  const ledger = ledgerFor("readiness-v22-review-request-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();

    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 22",
    ).toArray();
    const tableRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_completion_review_requests'",
    ).toArray();
    const triggerRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_completion_review_requests_immutable_fields'," +
        "'orchestrator_completion_review_requests_no_delete')",
    ).toArray();

    expect(migrationRows).toHaveLength(1);
    expect(tableRows).toHaveLength(1);
    expect(triggerRows).toHaveLength(2);
    expect(instance.ping().schemaVersion).toBe(25);
    expect(instance.ping().storage.requiredTables).toBe(true);
    expect(instance.ping().storage.completionReviewReceipts).toBe(true);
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


it("applies schema v24 immutable completion-review receipt migration idempotently", async () => {
  const ledger = ledgerFor("readiness-v24-review-receipt-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();
    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 24",
    ).toArray();
    const tableRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_completion_review_receipts'",
    ).toArray();
    const triggerRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_completion_review_receipts_immutable_fields'," +
        "'orchestrator_completion_review_receipts_no_delete','orchestrator_completion_review_receipts_no_replace')",
    ).toArray();
    expect(migrationRows).toHaveLength(1);
    expect(tableRows).toHaveLength(1);
    expect(triggerRows).toHaveLength(3);
    expect(instance.ping()).toMatchObject({
      ok: true,
      schemaVersion: 25,
      storage: {
        completionReviewReceipts: true,
        completionReviewLeases: true,
      },
    });
  });
});


it("initializes coordinated TenantDirectory v9 lifecycle beside Ledger v24", async () => {
  const tenantDirectory = env.TENANT_DIRECTORY.get(
    env.TENANT_DIRECTORY.idFromName("tenant-directory-v9-ledger-v24-integration"),
  );
  await runInDurableObject(tenantDirectory, async instance => {
    instance.ensureSchema();
    const status = instance.ping();
    const sql = instance.ctx.storage.sql;
    expect(status).toMatchObject({ ok: true, schemaVersion: 9 });
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'",
    ).toArray()).toHaveLength(1);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'",
    ).toArray()).toHaveLength(1);
  });

  const ledger = ledgerFor("tenant-directory-v9-ledger-v24-integration");
  await runInDurableObject(ledger, async instance => {
    expect(instance.ping().schemaVersion).toBeGreaterThanOrEqual(24);
  });
});


it("initializes coordinated TenantDirectory v9 lifecycle beside Ledger v24", async () => {
  const tenantDirectory = env.TENANT_DIRECTORY.get(
    env.TENANT_DIRECTORY.idFromName("tenant-directory-v9-ledger-v24-integration"),
  );
  await runInDurableObject(tenantDirectory, async instance => {
    instance.ensureSchema();
    const status = instance.ping();
    const sql = instance.ctx.storage.sql;
    expect(status).toMatchObject({ ok: true, schemaVersion: 9 });
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'",
    ).toArray()).toHaveLength(1);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'",
    ).toArray()).toHaveLength(1);
  });

  const ledger = ledgerFor("tenant-directory-v9-ledger-v24-integration");
  await runInDurableObject(ledger, async instance => {
    expect(instance.ping().schemaVersion).toBeGreaterThanOrEqual(24);
  });
});
