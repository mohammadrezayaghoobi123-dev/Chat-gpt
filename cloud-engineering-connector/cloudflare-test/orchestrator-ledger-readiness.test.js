import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

describe("OrchestratorLedger readiness and integrity diagnostics", () => {
  it("rolls back every v35 object and marker when full Outbox Receipt validation fails inside migration", async () => {
    const ledger = ledgerFor("migration-v35-atomic-outbox-validation-rollback");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);

      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_delete");
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_replace");
      sql.exec("DROP INDEX orchestrator_outbox_receipts_by_tenant_project");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 35");
      sql.exec("ALTER TABLE orchestrator_outbox_receipts ADD COLUMN unexpected_metadata TEXT");

      expect(() => instance.ensureSchema()).toThrow(/canonical Outbox Receipt schema and immutable guards/i);

      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='orchestrator_outbox_receipts_by_tenant_project'",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
          "'orchestrator_outbox_receipts_no_update'," +
          "'orchestrator_outbox_receipts_no_delete'," +
          "'orchestrator_outbox_receipts_no_replace')",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "PRAGMA table_info(orchestrator_outbox_receipts)",
      ).toArray().some(column => column.name === "unexpected_metadata")).toBe(true);
    });
  });

  it("rejects pre-existing malformed v35 guards atomically without recording the migration marker", async () => {
    const ledger = ledgerFor("migration-v35-preexisting-malformed-outbox-objects");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_update");
      sql.exec(
        "CREATE TRIGGER orchestrator_outbox_receipts_no_update " +
          "BEFORE UPDATE ON orchestrator_outbox_receipts " +
          "WHEN NEW.event_id <> OLD.event_id " +
          "BEGIN SELECT RAISE(ABORT, 'OUTBOX_RECEIPT_IMMUTABLE'); END",
      );
      sql.exec("DROP INDEX orchestrator_outbox_receipts_by_tenant_project");
      sql.exec(
        "CREATE INDEX orchestrator_outbox_receipts_by_tenant_project " +
          "ON orchestrator_outbox_receipts(project_id, tenant_id)",
      );
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 35");

      expect(() => instance.ensureSchema()).toThrow(
        /canonical Outbox Receipt schema and immutable guards/i,
      );

      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(0);
      const triggerSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='orchestrator_outbox_receipts_no_update'",
      ).toArray()[0]?.sql ?? "";
      expect(triggerSql.toLowerCase()).toContain("when new.event_id <> old.event_id");
      const indexSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_outbox_receipts_by_tenant_project'",
      ).toArray()[0]?.sql ?? "";
      expect(indexSql.toLowerCase()).toContain("(project_id, tenant_id)");
    });
  });

  it("revalidates persisted v35 schema when the migration marker already exists", async () => {
    const ledger = ledgerFor("migration-v35-existing-marker-malformed-guard");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(1);
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_update");
      sql.exec(
        "CREATE TRIGGER orchestrator_outbox_receipts_no_update " +
          "BEFORE UPDATE ON orchestrator_outbox_receipts " +
          "WHEN NEW.event_id <> OLD.event_id " +
          "BEGIN SELECT RAISE(ABORT, 'OUTBOX_RECEIPT_IMMUTABLE'); END",
      );

      expect(() => instance.ensureSchema()).toThrow(
        /canonical Outbox Receipt schema and immutable guards/i,
      );
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(1);
      const triggerSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='orchestrator_outbox_receipts_no_update'",
      ).toArray()[0]?.sql ?? "";
      expect(triggerSql.toLowerCase()).toContain("when new.event_id <> old.event_id");
    });
  });

  it("revalidates the persisted v35 scoped index when the migration marker already exists", async () => {
    const ledger = ledgerFor("migration-v35-existing-marker-malformed-index");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(1);
      sql.exec("DROP INDEX orchestrator_outbox_receipts_by_tenant_project");
      sql.exec(
        "CREATE INDEX orchestrator_outbox_receipts_by_tenant_project " +
          "ON orchestrator_outbox_receipts(project_id, tenant_id)",
      );

      expect(() => instance.ensureSchema()).toThrow(
        /canonical Outbox Receipt schema and immutable guards/i,
      );
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(1);
      const indexSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_outbox_receipts_by_tenant_project'",
      ).toArray()[0]?.sql ?? "";
      expect(indexSql.toLowerCase()).toContain("(project_id, tenant_id)");
    });
  });

  it("rejects weakened pre-existing Outbox Receipt CHECK constraints atomically and preserves rows", async () => {
    const ledger = ledgerFor("migration-v35-weakened-outbox-receipt-check");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const eventId = "malformed-schema-event";
      sql.exec(
        "INSERT INTO orchestrator_outbox_receipts " +
          "(event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, tenant_id, project_id, lease_generation) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        eventId, "task.admitted", 1, "a".repeat(64), "test-consumer", 1, "tenant-test", "project-test", 1,
      );
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_delete");
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_replace");
      sql.exec("DROP INDEX orchestrator_outbox_receipts_by_tenant_project");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 35");
      sql.exec(`
        CREATE TABLE orchestrator_outbox_receipts_malformed (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          schema_version INTEGER NOT NULL CHECK(schema_version = 1 OR 1 = 1),
          envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256) = 64),
          consumer_id TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT '__legacy__',
          project_id TEXT NOT NULL DEFAULT '__legacy__',
          lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0)
        )
      `);
      sql.exec(
        "INSERT INTO orchestrator_outbox_receipts_malformed " +
          "(event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, tenant_id, project_id, lease_generation) " +
          "SELECT event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, tenant_id, project_id, lease_generation " +
          "FROM orchestrator_outbox_receipts",
      );
      sql.exec("DROP TABLE orchestrator_outbox_receipts");
      sql.exec("ALTER TABLE orchestrator_outbox_receipts_malformed RENAME TO orchestrator_outbox_receipts");

      expect(() => instance.ensureSchema()).toThrow(
        /canonical Outbox Receipt schema and immutable guards/i,
      );
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 35",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT event_id, schema_version, tenant_id, project_id, lease_generation " +
          "FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).toArray()).toEqual([{
        event_id: eventId, schema_version: 1, tenant_id: "tenant-test",
        project_id: "project-test", lease_generation: 1,
      }]);
      const tableSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_outbox_receipts'",
      ).toArray()[0]?.sql ?? "";
      expect(tableSql.toLowerCase()).toContain("check(schema_version = 1 or 1 = 1)");
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='orchestrator_outbox_receipts_by_tenant_project'",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
          "'orchestrator_outbox_receipts_no_update'," +
          "'orchestrator_outbox_receipts_no_delete'," +
          "'orchestrator_outbox_receipts_no_replace')",
      ).toArray()).toHaveLength(0);
    });
  });

  it("keeps deep SQLite integrity scans off the readiness path", async () => {
    const ledger = ledgerFor("readiness-bounded-check");
    await runInDurableObject(ledger, async instance => {
      const execSpy = vi.spyOn(instance.ctx.storage.sql, "exec");
      const result = instance.ping();

      expect(result.ok).toBe(true);
      expect(result.schemaVersion).toBe(35);
      expect(result.storage.requiredTables).toBe(true);
      expect(result.storage.outboxReceiptIntegrity).toBe(true);
      expect(result.storage.outboxReceiptTriggers).toBe(true);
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


  it("fails readiness closed when a named Outbox Receipt trigger has a weakened definition", async () => {
    const ledger = ledgerFor("readiness-v35-weakened-outbox-receipt-trigger");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_outbox_receipts_no_update");
      sql.exec(
        "CREATE TRIGGER orchestrator_outbox_receipts_no_update " +
          "BEFORE UPDATE ON orchestrator_outbox_receipts " +
          "WHEN NEW.event_id <> OLD.event_id " +
          "BEGIN SELECT RAISE(ABORT, 'OUTBOX_RECEIPT_IMMUTABLE'); END",
      );

      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.schemaVersion).toBe(35);
      expect(status.storage.outboxReceiptIntegrity).toBe(false);
      expect(status.storage.outboxReceiptTriggers).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical .*Outbox Receipt .*guards/i);
    });
  });


  it("fails readiness closed when an unexpected trigger is attached to the Outbox Receipt table", async () => {
    const ledger = ledgerFor("readiness-v35-unexpected-outbox-receipt-trigger");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "CREATE TRIGGER unexpected_outbox_receipt_side_effect AFTER INSERT ON orchestrator_outbox_receipts BEGIN SELECT 1; END",
      );

      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.storage.outboxReceiptIntegrity).toBe(false);
      expect(status.storage.outboxReceiptTriggers).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(
        /canonical Outbox Receipt schema and immutable guards/i,
      );
    });
  });

  it("fails readiness closed when the Outbox Receipt schema contains an unexpected column", async () => {
    const ledger = ledgerFor("readiness-v35-outbox-receipt-unexpected-column");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("ALTER TABLE orchestrator_outbox_receipts ADD COLUMN unexpected_metadata TEXT");

      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.schemaVersion).toBe(35);
      expect(status.storage.outboxReceiptIntegrity).toBe(false);
      expect(status.storage.outboxReceiptSchemaIntegrity).toBe(false);
      expect(status.storage.outboxReceiptTriggers).toBe(true);
      expect(() => instance.ensureSchema()).toThrow(/canonical Outbox Receipt schema/i);
    });
  });

  it("fails readiness closed when the Outbox Receipt tenant/project schema is incomplete", async () => {
    const ledger = ledgerFor("readiness-v35-outbox-receipt-missing-project-scope");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_outbox_receipts_by_tenant_project'",
      ).toArray()).toHaveLength(1);
      sql.exec("DROP INDEX orchestrator_outbox_receipts_by_tenant_project");
      sql.exec("ALTER TABLE orchestrator_outbox_receipts DROP COLUMN project_id");

      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.schemaVersion).toBe(35);
      expect(status.storage.outboxReceiptIntegrity).toBe(false);
      expect(status.storage.outboxReceiptSchemaIntegrity).toBe(false);
      expect(status.storage.outboxReceiptTriggers).toBe(true);
      expect(() => instance.ensureSchema()).toThrow(/canonical Outbox Receipt schema/i);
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

  it("fails readiness closed when a persisted Admission Receipt CHECK constraint is weakened", async () => {
    const ledger = ledgerFor("readiness-v34-weakened-admission-receipt-check");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);

      const tableSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
      ).toArray()[0]?.sql;
      expect(typeof tableSql).toBe("string");
      expect(tableSql).toContain("CHECK(membership_version > 0)");
      // Prove the fixture is canonical before changing exactly one CHECK clause.
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);
      expect(() => instance.ensureSchema()).not.toThrow();

      const indexes = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='orchestrator_task_admission_receipts' AND sql IS NOT NULL",
      ).toArray().map(row => row.sql);
      const triggers = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
      ).toArray().map(row => row.sql);
      const originalCount = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count;

      const readNonCheckContract = () => ({
        columns: sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)").toArray()
          .map(row => [row.name, row.type, Number(row.notnull), Number(row.pk), row.dflt_value]),
        foreignKeys: sql.exec("PRAGMA foreign_key_list(orchestrator_task_admission_receipts)").toArray()
          .map(row => [row.table, row.from, row.to, String(row.on_delete).toUpperCase()])
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        uniqueIndexes: sql.exec("PRAGMA index_list(orchestrator_task_admission_receipts)").toArray()
          .filter(row => Number(row.unique) === 1)
          .map(row => sql.exec('PRAGMA index_info("' + row.name.replaceAll('"', '""') + '")')
            .toArray().sort((a, b) => Number(a.seqno) - Number(b.seqno)).map(column => column.name).join("|"))
          .sort(),
        triggers: sql.exec(
          "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts' ORDER BY name",
        ).toArray().map(row => [row.name, row.sql]),
      });
      const originalNonCheckContract = readNonCheckContract();

      for (const trigger of sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
      ).toArray()) {
        sql.exec("DROP TRIGGER \"" + trigger.name.replaceAll('"', '""') + "\"");
      }
      sql.exec("DROP INDEX orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      // Keep the expected fragment inside a SQL string literal while removing
      // the actual membership CHECK. Substring matching must not mistake text
      // data for an executable CHECK expression.
      const weakenedTableSql = tableSql.replace(
        "CHECK(membership_version > 0)",
        "CHECK('CHECK(membership_version > 0)' = 'CHECK(membership_version > 0)')",
      );
      expect(weakenedTableSql).not.toBe(tableSql);
      sql.exec(weakenedTableSql);
      for (const indexSql of indexes) sql.exec(indexSql);
      for (const triggerSql of triggers) sql.exec(triggerSql);

      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count).toBe(originalCount);
      expect(readNonCheckContract()).toEqual(originalNonCheckContract);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical Admission Receipt storage is damaged/i);
      const persistedDdl = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
      ).toArray()[0]?.sql ?? "";
      expect(persistedDdl).toContain(
        "CHECK('CHECK(membership_version > 0)' = 'CHECK(membership_version > 0)')",
      );
    });
  });



  it("fails readiness closed when an unexpected trigger is attached to the Admission Receipt table", async () => {
    const ledger = ledgerFor("readiness-v34-unexpected-admission-receipt-trigger");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "CREATE TRIGGER unexpected_admission_receipt_side_effect AFTER INSERT ON orchestrator_task_admission_receipts BEGIN SELECT 1; END",
      );

      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(
        /canonical Admission Receipt storage is damaged/i,
      );
    });
  });

  it("does not accept a CHECK expression supplied only by a SQL comment", async () => {
    const ledger = ledgerFor("readiness-v34-commented-admission-check");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const tableName = "orchestrator_task_admission_receipts";
      const tableSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
        tableName,
      ).toArray()[0]?.sql ?? "";
      expect(tableSql).toContain("CHECK(membership_version > 0)");
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);

      const triggers = sql.exec(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?",
        tableName,
      ).toArray();
      const scopeIndex = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_task_admission_receipts_by_scope'",
      ).toArray()[0]?.sql;
      expect(scopeIndex).toBeTruthy();
      for (const trigger of triggers) {
        sql.exec("DROP TRIGGER \"" + trigger.name.replaceAll('"', '""') + "\"");
      }
      sql.exec("DROP INDEX orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      const weakenedTableSql = tableSql.replace(
        "CHECK(membership_version > 0)",
        "/* CHECK(membership_version > 0) */",
      );
      expect(weakenedTableSql).not.toBe(tableSql);
      sql.exec(weakenedTableSql);
      sql.exec(scopeIndex);
      for (const trigger of triggers) sql.exec(trigger.sql);

      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical Admission Receipt storage is damaged/i);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
    });
  });

  it("fails readiness closed when the immutable Admission Receipt cross-mode guard is weakened", async () => {
    const ledger = ledgerFor("readiness-v34-weakened-admission-receipt-trigger");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_replace");
      sql.exec(
        "CREATE TRIGGER orchestrator_task_admission_receipts_no_replace " +
          "BEFORE INSERT ON orchestrator_task_admission_receipts " +
          "WHEN EXISTS (SELECT 1 FROM orchestrator_task_admission_receipts WHERE admission_id = NEW.admission_id) " +
          "BEGIN SELECT RAISE(ABORT, 'Task Admission receipt identity cannot be replaced'); END",
      );
      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical Admission Receipt storage is damaged/i);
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
    expect(instance.ping().schemaVersion).toBe(35);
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
      schemaVersion: 35,
      storage: {
        completionReviewReceipts: true,
        completionReviewLeases: true,
      },
    });
  });
});


it("initializes coordinated TenantDirectory v15 lifecycle beside Ledger v25", async () => {
  const tenantDirectory = env.TENANT_DIRECTORY.get(
    env.TENANT_DIRECTORY.idFromName("tenant-directory-v13-ledger-v25-integration"),
  );
  await runInDurableObject(tenantDirectory, async instance => {
    instance.ensureSchema();
    const status = instance.ping();
    const sql = instance.ctx.storage.sql;
    expect(status).toMatchObject({ ok: true, schemaVersion: 20, membershipRevocationFinalizationIntegrity: true, leaseRenewalReservationIntegrity: true });
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'",
    ).toArray()).toHaveLength(1);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'",
    ).toArray()).toHaveLength(1);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_lease_renewal_reservations'",
    ).toArray()).toHaveLength(1);
  });

  const ledger = ledgerFor("tenant-directory-v11-ledger-v25-integration");
  await runInDurableObject(ledger, async instance => {
    expect(instance.ping().schemaVersion).toBeGreaterThanOrEqual(24);
  });
});


describe("OrchestratorLedger terminal task receipts", () => {
  it("returns a scoped immutable receipt only for a task with its admission receipt", async () => {
    const stub = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("terminal-task-receipt"),
    );
    // runInDurableObject below initializes the SQLite-backed Durable Object.

    const now = Date.now();
    const taskId = "task-terminal-receipt-001";
    const tenantId = "tenant-terminal-receipt-001";
    const projectId = "project-terminal-receipt-001";
    const task = {
      taskId,
      tenantId,
      projectId,
      state: "COMPLETED",
      version: 3,
      createdAt: now - 1_000,
      updatedAt: now,
    };
    const admission = {
      admissionId: "admission-terminal-receipt-001",
      jti: "jti-terminal-receipt-001",
      taskId,
      tenantId,
      projectId,
      principalId: "principal-terminal-receipt",
      action: "task.create",
      resourceDigest: "1".repeat(64),
      taskDigest: "2".repeat(64),
      idempotencyKeyDigest: "3".repeat(64),
      inputHash: "4".repeat(64),
      membershipId: "membership-terminal-receipt",
      membershipVersion: 1,
      policyScopeEpoch: 0,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "5".repeat(64),
      policyDecisionId: "decision-terminal-receipt",
      issuedAt: now - 2_000,
      expiresAt: now - 1_000,
      keyId: "registry-test",
      grantDigest: "6".repeat(64),
      createdAt: now - 2_000,
    };

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_tasks(" +
        "task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        taskId,
        "idempotency-terminal-receipt-001",
        "4".repeat(64),
        task.state,
        task.version,
        JSON.stringify(task),
        task.createdAt,
        task.updatedAt,
      );
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts(" +
        "admission_id, admission_mode, jti, task_id, tenant_id, project_id, principal_id, action, resource_digest, " +
        "task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, " +
        "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
        "issued_at, expires_at, key_id, grant_digest, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        admission.admissionId,
        "legacy_platform_admission",
        admission.jti,
        admission.taskId,
        admission.tenantId,
        admission.projectId,
        admission.principalId,
        admission.action,
        admission.resourceDigest,
        admission.taskDigest,
        admission.idempotencyKeyDigest,
        admission.inputHash,
        admission.membershipId,
        admission.membershipVersion,
        admission.policyScopeEpoch,
        admission.policyRuleVersion,
        admission.policyRuleResourceDigest,
        admission.policyDecisionId,
        admission.issuedAt,
        admission.expiresAt,
        admission.keyId,
        admission.grantDigest,
        admission.createdAt,
      );
    });

    const receipt = await stub.getTerminalTaskReceipt({ taskId, tenantId, projectId });
    expect(receipt).toMatchObject({
      found: true,
      valid: false,
      terminal: false,
      reason: "TASK_COMPLETION_REVIEW_RECEIPT_MISSING",
    });
    expect(receipt).not.toHaveProperty("receiptDigest");
    await expect(stub.getTerminalTaskReceipt({
      taskId,
      tenantId: "tenant-substituted",
      projectId,
    })).resolves.toMatchObject({ found: false, valid: false, terminal: false });
  });
  it("fails readiness closed when an Admission Receipt foreign-key update action is weakened", async () => {
    const ledger = ledgerFor("readiness-v34-weakened-admission-receipt-foreign-key-update");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);
      expect(() => instance.ensureSchema()).not.toThrow();

      const tableSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
      ).toArray()[0]?.sql;
      expect(typeof tableSql).toBe("string");
      const indexes = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='orchestrator_task_admission_receipts' AND sql IS NOT NULL",
      ).toArray().map(row => row.sql);
      const triggers = sql.exec(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
      ).toArray();
      const columnsBefore = sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(row => [row.name, row.type, Number(row.notnull), Number(row.pk), row.dflt_value]);
      const rowCountBefore = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count;

      for (const trigger of triggers) {
        sql.exec("DROP TRIGGER \"" + trigger.name.replaceAll('"', '""') + "\"");
      }
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      const weakenedTableSql = tableSql.replace(
        "REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT",
        "REFERENCES orchestrator_tasks(task_id) ON UPDATE CASCADE ON DELETE RESTRICT",
      );
      expect(weakenedTableSql).not.toBe(tableSql);
      sql.exec(weakenedTableSql);
      for (const indexSql of indexes) sql.exec(indexSql);
      for (const trigger of triggers) sql.exec(trigger.sql);

      const foreignKeys = sql.exec(
        "PRAGMA foreign_key_list(orchestrator_task_admission_receipts)",
      ).toArray();
      expect(foreignKeys.find(row => row.from === "task_id")?.on_update).toBe("CASCADE");
      expect(sql.exec(
        "PRAGMA table_info(orchestrator_task_admission_receipts)",
      ).toArray().map(row => [row.name, row.type, Number(row.notnull), Number(row.pk), row.dflt_value]))
        .toEqual(columnsBefore);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_task_admission_receipts",
      ).one().count).toBe(rowCountBefore);
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical Admission Receipt storage is damaged/i);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 34",
      ).toArray()).toHaveLength(1);
    });
  });

  it("fails readiness closed when the Admission Receipt scope index has a non-canonical definition", async () => {
    const ledger = ledgerFor("readiness-v34-non-canonical-admission-receipt-index");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);
      expect(() => instance.ensureSchema()).not.toThrow();

      const originalIndex = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_task_admission_receipts_by_scope'",
      ).toArray()[0]?.sql;
      expect(originalIndex).toContain("(tenant_id, project_id, task_id)");
      sql.exec("DROP INDEX orchestrator_task_admission_receipts_by_scope");
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope " +
          "ON orchestrator_task_admission_receipts(project_id, tenant_id, task_id)",
      );

      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical Admission Receipt storage is damaged/i);
      const persistedIndex = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_task_admission_receipts_by_scope'",
      ).toArray()[0]?.sql;
      expect(persistedIndex).toContain("(project_id, tenant_id, task_id)");
    });
  });


  it("fails readiness closed when an Admission Receipt required unique index is partial", async () => {
    const ledger = ledgerFor("readiness-v34-partial-admission-receipt-unique-index");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);
      expect(() => instance.ensureSchema()).not.toThrow();

      const tableSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
      ).toArray()[0]?.sql;
      const scopeIndexSql = sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_task_admission_receipts_by_scope'",
      ).toArray()[0]?.sql;
      const triggers = sql.exec(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
      ).toArray();
      expect(typeof tableSql).toBe("string");
      expect(typeof scopeIndexSql).toBe("string");
      expect(triggers).toHaveLength(3);

      for (const trigger of triggers) {
        sql.exec('DROP TRIGGER "' + trigger.name.replaceAll('"', '""') + '"');
      }
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");

      let weakenedTableSql = tableSql
        .replace("receipt_id TEXT UNIQUE,", "receipt_id TEXT,")
        .replace("admission_id TEXT NOT NULL UNIQUE,", "admission_id TEXT NOT NULL,")
        .replace("jti TEXT UNIQUE,", "jti TEXT,")
        .replace("task_id TEXT NOT NULL UNIQUE REFERENCES", "task_id TEXT NOT NULL REFERENCES")
        .replace("audit_event_id TEXT UNIQUE REFERENCES", "audit_event_id TEXT REFERENCES")
        .replace("          created_at INTEGER,\n          UNIQUE(tenant_id, project_id, idempotency_key_digest),\n          UNIQUE(issuer, admission_jti)", "          created_at INTEGER");
      expect(weakenedTableSql).not.toBe(tableSql);
      sql.exec(weakenedTableSql);

      sql.exec("CREATE UNIQUE INDEX test_receipt_id_unique ON orchestrator_task_admission_receipts(receipt_id)");
      sql.exec("CREATE UNIQUE INDEX test_admission_id_partial_unique ON orchestrator_task_admission_receipts(admission_id) WHERE admission_id IS NOT NULL");
      sql.exec("CREATE UNIQUE INDEX test_jti_unique ON orchestrator_task_admission_receipts(jti)");
      sql.exec("CREATE UNIQUE INDEX test_task_id_unique ON orchestrator_task_admission_receipts(task_id)");
      sql.exec("CREATE UNIQUE INDEX test_audit_event_id_unique ON orchestrator_task_admission_receipts(audit_event_id)");
      sql.exec("CREATE UNIQUE INDEX test_scope_idempotency_unique ON orchestrator_task_admission_receipts(tenant_id, project_id, idempotency_key_digest)");
      sql.exec("CREATE UNIQUE INDEX test_issuer_admission_jti_unique ON orchestrator_task_admission_receipts(issuer, admission_jti)");
      sql.exec(scopeIndexSql);
      for (const trigger of triggers) sql.exec(trigger.sql);

      const partialUnique = sql.exec(
        "PRAGMA index_list(orchestrator_task_admission_receipts)",
      ).toArray().find(index => index.name === "test_admission_id_partial_unique");
      expect(Number(partialUnique?.partial)).toBe(1);
      const uniqueIndexes = sql.exec(
        "PRAGMA index_list(orchestrator_task_admission_receipts)",
      ).toArray().filter(index => Number(index.unique) === 1);
      const uniqueSignatures = uniqueIndexes.map(index =>
        sql.exec('PRAGMA index_info("' + index.name.replaceAll('"', '""') + '")')
          .toArray().sort((left, right) => Number(left.seqno) - Number(right.seqno))
          .map(column => column.name).join("|"),
      ).sort();
      expect(uniqueSignatures).toEqual([
        "admission_id", "audit_event_id", "issuer|admission_jti", "jti",
        "receipt_id", "task_id", "tenant_id|project_id|idempotency_key_digest",
      ].sort());
      expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow(/canonical Admission Receipt storage is damaged/i);
    });
  });

});


it("fails readiness closed when a required Admission Receipt unique index changes collation", async () => {
  const ledger = ledgerFor("readiness-v34-unique-index-xinfo-collation");
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);
    expect(() => instance.ensureSchema()).not.toThrow();

    const tableSql = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
    ).toArray()[0]?.sql;
    const indexes = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='orchestrator_task_admission_receipts' AND sql IS NOT NULL",
    ).toArray().map(row => row.sql);
    const triggers = sql.exec(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
    ).toArray();
    expect(typeof tableSql).toBe("string");
    expect(triggers).toHaveLength(3);

    for (const trigger of triggers) {
      sql.exec('DROP TRIGGER "' + trigger.name.replaceAll('"', '""') + '"');
    }
    sql.exec("DROP TABLE orchestrator_task_admission_receipts");
    const alteredTableSql = tableSql.replace(
      "admission_id TEXT NOT NULL UNIQUE,",
      "admission_id TEXT NOT NULL COLLATE NOCASE UNIQUE,",
    );
    expect(alteredTableSql).not.toBe(tableSql);
    sql.exec(alteredTableSql);
    for (const indexSql of indexes) sql.exec(indexSql);
    for (const trigger of triggers) sql.exec(trigger.sql);

    const uniqueIndex = sql.exec(
      "PRAGMA index_list(orchestrator_task_admission_receipts)",
    ).toArray().filter(row => Number(row.unique) === 1).find(index => {
      const escapedName = index.name.replaceAll('"', '""');
      return sql.exec('PRAGMA index_info("' + escapedName + '")').toArray()
        .some(column => column.name === "admission_id");
    });
    expect(typeof uniqueIndex?.name).toBe("string");
    const xinfo = sql.exec(
      'PRAGMA index_xinfo("' + uniqueIndex.name.replaceAll('"', '""') + '")',
    ).toArray();
    expect(xinfo.find(row => Number(row.key) === 1 && row.name === "admission_id")?.coll)
      .toBe("NOCASE");

    expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(false);
    expect(() => instance.ensureSchema()).toThrow(
      /canonical Admission Receipt storage is damaged/i,
    );
  });
});

it("fails readiness closed when a required Admission Receipt unique index changes sort direction", async () => {
  const ledger = ledgerFor("readiness-v34-unique-index-xinfo-desc");
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(true);
    expect(() => instance.ensureSchema()).not.toThrow();

    const tableSql = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='orchestrator_task_admission_receipts'",
    ).toArray()[0]?.sql;
    const indexes = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='orchestrator_task_admission_receipts' AND sql IS NOT NULL",
    ).toArray().map(row => row.sql);
    const triggers = sql.exec(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='orchestrator_task_admission_receipts'",
    ).toArray();
    expect(typeof tableSql).toBe("string");
    expect(triggers).toHaveLength(3);

    for (const trigger of triggers) {
      sql.exec('DROP TRIGGER "' + trigger.name.replaceAll('"', '""') + '"');
    }
    sql.exec("DROP TABLE orchestrator_task_admission_receipts");
    const alteredTableSql = tableSql.replace(
      "admission_id TEXT NOT NULL UNIQUE,",
      "admission_id TEXT NOT NULL,",
    );
    expect(alteredTableSql).not.toBe(tableSql);
    expect(alteredTableSql.endsWith(")")).toBe(true);
    sql.exec(alteredTableSql.slice(0, -1) + ", UNIQUE(admission_id DESC))");
    for (const indexSql of indexes) sql.exec(indexSql);
    for (const trigger of triggers) sql.exec(trigger.sql);

    const uniqueIndex = sql.exec(
      "PRAGMA index_list(orchestrator_task_admission_receipts)",
    ).toArray().filter(row => Number(row.unique) === 1).find(index => {
      const escapedName = index.name.replaceAll('"', '""');
      return sql.exec('PRAGMA index_info("' + escapedName + '")').toArray()
        .some(column => column.name === "admission_id");
    });
    expect(typeof uniqueIndex?.name).toBe("string");
    const xinfo = sql.exec(
      'PRAGMA index_xinfo("' + uniqueIndex.name.replaceAll('"', '""') + '")',
    ).toArray();
    expect(xinfo.find(row => Number(row.key) === 1 && row.name === "admission_id")?.desc)
      .toBe(1);

    expect(instance.ping().storage.admissionReceiptV34Integrity).toBe(false);
    expect(() => instance.ensureSchema()).toThrow(
      /canonical Admission Receipt storage is damaged/i,
    );
  });
});
