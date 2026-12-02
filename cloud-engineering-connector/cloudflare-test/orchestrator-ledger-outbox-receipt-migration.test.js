describe("OrchestratorLedger Outbox receipt generation migration v14", () => {
  it("adds generation zero to legacy receipts and preserves their immutable content", async () => {
    const ledger = ledgerFor("outbox-receipt-v13-to-v14-preserve");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const columns = new Set(sql.exec("PRAGMA table_info(orchestrator_outbox_receipts)").toArray().map(row => row.name));
      if (columns.has("lease_generation")) {
        sql.exec("ALTER TABLE orchestrator_outbox_receipts DROP COLUMN lease_generation");
      }
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 14");
      sql.exec(
        "INSERT INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, ?, ?)",
        "legacy-receipt-v14", "task.created", "a".repeat(64), "orchestrator-outbox-consumer",
        Date.now() - 10, "tenant-alpha", "project-red",
      );

      instance.ensureSchema();

      const receipt = sql.exec(
        "SELECT event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id FROM orchestrator_outbox_receipts WHERE event_id = ?",
        "legacy-receipt-v14",
      ).toArray()[0];
      expect(receipt).toMatchObject({
        event_id: "legacy-receipt-v14",
        event_type: "task.created",
        schema_version: 1,
        envelope_sha256: "a".repeat(64),
        consumer_id: "orchestrator-outbox-consumer",
        lease_generation: 0,
        tenant_id: "tenant-alpha",
        project_id: "project-red",
      });
      expect(sql.exec("SELECT version FROM orchestrator_schema_migrations WHERE version = 14").toArray()[0]?.version).toBe(14);
      expect(instance.ping().schemaVersion).toBe(14);
    });
  });

  it("rolls back the receipt column addition when the v14 migration marker fails", async () => {
    const ledger = ledgerFor("outbox-receipt-v14-marker-rollback");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const columns = new Set(sql.exec("PRAGMA table_info(orchestrator_outbox_receipts)").toArray().map(row => row.name));
      if (columns.has("lease_generation")) {
        sql.exec("ALTER TABLE orchestrator_outbox_receipts DROP COLUMN lease_generation");
      }
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 14");
      sql.exec(`
        CREATE TRIGGER reject_v14_migration_marker
        BEFORE INSERT ON orchestrator_schema_migrations
        WHEN NEW.version = 14
        BEGIN
          SELECT RAISE(ABORT, 'forced v14 marker failure');
        END
      `);

      expect(() => instance.ensureSchema()).toThrow(/forced v14 marker failure/);
      expect(new Set(sql.exec("PRAGMA table_info(orchestrator_outbox_receipts)").toArray().map(row => row.name)).has("lease_generation")).toBe(false);
      expect(sql.exec("SELECT version FROM orchestrator_schema_migrations WHERE version = 14").toArray()[0]).toBeUndefined();

      sql.exec("DROP TRIGGER reject_v14_migration_marker");
      instance.ensureSchema();
      expect(new Set(sql.exec("PRAGMA table_info(orchestrator_outbox_receipts)").toArray().map(row => row.name)).has("lease_generation")).toBe(true);
      expect(sql.exec("SELECT version FROM orchestrator_schema_migrations WHERE version = 14").toArray()[0]?.version).toBe(14);
      expect(instance.ping().schemaVersion).toBe(14);
    });
  });
});
