import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const CANDIDATE_V26_DESCRIPTION =
  "Persist monotonic Platform Admission key trust state and signer keyset version in every Admission Receipt";

const LEASE_TRIGGER_NAMES = [
  "orchestrator_lease_renewal_receipts_no_update",
  "orchestrator_lease_renewal_receipts_no_delete",
  "orchestrator_lease_renewal_receipts_no_replace",
  "orchestrator_lease_renewal_receipts_insert_guard",
];

const KEYSET_TRIGGER_NAMES = [
  "orchestrator_admission_keyset_state_no_delete",
  "orchestrator_admission_keyset_state_monotonic",
];

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function seedCandidateV26KeysetShape(sql) {
  sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_no_update");
  sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_no_delete");
  sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_no_replace");
  sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_insert_guard");
  sql.exec("DROP INDEX IF EXISTS orchestrator_lease_renewal_receipts_by_scope");
  sql.exec("DROP TABLE IF EXISTS orchestrator_lease_renewal_receipts");

  sql.exec(`
    CREATE TABLE IF NOT EXISTS orchestrator_admission_keyset_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      version INTEGER NOT NULL CHECK(version > 0),
      fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
      updated_at INTEGER NOT NULL CHECK(updated_at > 0)
    )
  `);
  const receiptColumns = new Set(
    sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)").toArray().map(row => row.name),
  );
  if (!receiptColumns.has("signer_keyset_version")) {
    sql.exec(
      "ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN signer_keyset_version INTEGER " +
        "CHECK(signer_keyset_version IS NULL OR signer_keyset_version > 0)",
    );
  }
  sql.exec(
    "CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_state_no_delete " +
      "BEFORE DELETE ON orchestrator_admission_keyset_state " +
      "BEGIN SELECT RAISE(ABORT, 'ADMISSION_KEYSET_STATE_IMMUTABLE'); END",
  );
  sql.exec(
    "CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_state_monotonic " +
      "BEFORE UPDATE ON orchestrator_admission_keyset_state " +
      "WHEN NEW.version < OLD.version OR " +
      "(NEW.version = OLD.version AND NEW.fingerprint <> OLD.fingerprint) " +
      "BEGIN SELECT RAISE(ABORT, 'ADMISSION_KEYSET_VERSION_ROLLBACK'); END",
  );
  sql.exec(
    "INSERT INTO orchestrator_admission_keyset_state (singleton, version, fingerprint, updated_at) VALUES (1, 7, ?, 700)",
    "a".repeat(64),
  );
  sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version IN (26, 27, 28)");
  sql.exec(
    "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (26, 600, ?)",
    CANDIDATE_V26_DESCRIPTION,
  );
}

describe("OrchestratorLedger migration identity reconciliation", () => {
  it("recovers a candidate-v26 keyset database without losing state or fabricating Lease receipts", async () => {
    const ledger = ledgerFor("migration-identity-candidate-v26-recovery");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      seedCandidateV26KeysetShape(sql);

      expect(() => instance.ensureSchema()).not.toThrow();

      const leaseTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_lease_renewal_receipts'",
      ).toArray();
      const leaseTriggers = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (?, ?, ?, ?)",
        ...LEASE_TRIGGER_NAMES,
      ).toArray().map(row => row.name).sort();
      const keysetTriggers = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (?, ?)",
        ...KEYSET_TRIGGER_NAMES,
      ).toArray().map(row => row.name).sort();
      const keyset = sql.exec(
        "SELECT singleton, version, fingerprint, updated_at FROM orchestrator_admission_keyset_state WHERE singleton = 1",
      ).toArray()[0];
      const leaseReceipts = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts",
      ).toArray()[0].count;
      const canonicalMigrations = sql.exec(
        "SELECT version, description FROM orchestrator_schema_migrations WHERE version IN (27, 28) ORDER BY version",
      ).toArray();
      const legacyV26 = sql.exec(
        "SELECT description FROM orchestrator_schema_migrations WHERE version = 26",
      ).toArray()[0];

      expect(leaseTable).toHaveLength(1);
      expect(leaseTriggers).toEqual([...LEASE_TRIGGER_NAMES].sort());
      expect(keysetTriggers).toEqual([...KEYSET_TRIGGER_NAMES].sort());
      expect(keyset).toEqual({
        singleton: 1,
        version: 7,
        fingerprint: "a".repeat(64),
        updated_at: 700,
      });
      expect(leaseReceipts).toBe(0);
      expect(legacyV26.description).toBe(CANDIDATE_V26_DESCRIPTION);
      expect(canonicalMigrations.map(row => row.version)).toEqual([27, 28]);
      expect(new Set(canonicalMigrations.map(row => row.description)).size).toBe(2);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 28 });
    });
  });
  it("reconciles a parent-v26 Lease database and adds Admission keyset state", async () => {
    const ledger = ledgerFor("migration-identity-parent-v26-reconciliation");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const leaseReceiptCountBefore = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts",
      ).toArray()[0].count;
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_admission_keyset_state_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_admission_keyset_state_monotonic");
      sql.exec("DROP TABLE IF EXISTS orchestrator_admission_keyset_state");
      sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN signer_keyset_version");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version IN (26, 27, 28)");
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (26, 600, ?)",
        "Consume Directory-signed Lease-renewal Permits atomically with Lease updates",
      );

      expect(() => instance.ensureSchema()).not.toThrow();

      const leaseTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_lease_renewal_receipts'",
      ).toArray();
      const leaseTriggers = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (?, ?, ?, ?)",
        ...LEASE_TRIGGER_NAMES,
      ).toArray().map(row => row.name).sort();
      const keyset = sql.exec(
        "SELECT singleton, version, fingerprint, updated_at FROM orchestrator_admission_keyset_state WHERE singleton = 1",
      ).toArray();
      const keysetTriggers = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (?, ?)",
        ...KEYSET_TRIGGER_NAMES,
      ).toArray().map(row => row.name).sort();
      const leaseReceiptCountAfter = sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts",
      ).toArray()[0].count;
      const canonicalMigrations = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version IN (27, 28) ORDER BY version",
      ).toArray().map(row => row.version);

      expect(leaseTable).toHaveLength(1);
      expect(leaseTriggers).toEqual([...LEASE_TRIGGER_NAMES].sort());
      expect(keyset).toHaveLength(0);
      expect(keysetTriggers).toEqual([...KEYSET_TRIGGER_NAMES].sort());
      expect(leaseReceiptCountAfter).toBe(leaseReceiptCountBefore);
      expect(canonicalMigrations).toEqual([27, 28]);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 28 });
    });
  });

  it("upgrades a pre-v26 database to both canonical schema capabilities", async () => {
    const ledger = ledgerFor("migration-identity-pre-v26-upgrade");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_no_update");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_lease_renewal_receipts_insert_guard");
      sql.exec("DROP INDEX IF EXISTS orchestrator_lease_renewal_receipts_by_scope");
      sql.exec("DROP TABLE IF EXISTS orchestrator_lease_renewal_receipts");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_admission_keyset_state_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS orchestrator_admission_keyset_state_monotonic");
      sql.exec("DROP TABLE IF EXISTS orchestrator_admission_keyset_state");
      sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN signer_keyset_version");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version IN (26, 27, 28)");

      expect(() => instance.ensureSchema()).not.toThrow();

      const leaseTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_lease_renewal_receipts'",
      ).toArray();
      const keysetTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_admission_keyset_state'",
      ).toArray();
      const migrations = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version IN (26, 27, 28) ORDER BY version",
      ).toArray().map(row => row.version);

      expect(leaseTable).toHaveLength(1);
      expect(keysetTable).toHaveLength(1);
      expect(migrations).toEqual([27, 28]);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 28 });
    });
  });

});
