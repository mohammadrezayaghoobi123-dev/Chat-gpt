import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const LEASE_TRIGGERS = [
  "orchestrator_lease_renewal_receipts_no_update",
  "orchestrator_lease_renewal_receipts_no_delete",
  "orchestrator_lease_renewal_receipts_no_replace",
  "orchestrator_lease_renewal_receipts_insert_guard",
];

const KEYSET_TRIGGERS = [
  "orchestrator_admission_keyset_state_no_delete",
  "orchestrator_admission_keyset_state_monotonic",
];

const KEYSET_V26_DESCRIPTION =
  "Persist monotonic Platform Admission key trust state and signer keyset version in every Admission Receipt";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-alpha";
const PROJECT_ID = "project-red";
const WORKER_ID = "worker-a";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function tableExists(sql, name) {
  return sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?",
    name,
  ).toArray().length === 1;
}

function indexExists(sql, name) {
  return sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type='index' AND name=?",
    name,
  ).toArray().length === 1;
}

function triggerNames(sql) {
  return new Set(sql.exec(
    "SELECT name FROM sqlite_master WHERE type='trigger'",
  ).toArray().map(row => row.name));
}

function columnNames(sql, table) {
  return new Set(sql.exec(
    "PRAGMA table_info(" + table + ")",
  ).toArray().map(row => row.name));
}

function dropTriggers(sql, names) {
  for (const name of names) sql.exec("DROP TRIGGER IF EXISTS " + name);
}

function dropLeaseRenewalObjects(sql) {
  dropTriggers(sql, LEASE_TRIGGERS);
  sql.exec("DROP INDEX IF EXISTS orchestrator_lease_renewal_receipts_by_scope");
  sql.exec("DROP TABLE IF EXISTS orchestrator_lease_renewal_receipts");
}

function dropAdmissionKeysetObjects(sql, { dropColumn = true } = {}) {
  dropTriggers(sql, KEYSET_TRIGGERS);
  sql.exec("DROP TABLE IF EXISTS orchestrator_admission_keyset_state");
  if (dropColumn && columnNames(sql, "orchestrator_task_admission_receipts").has("signer_keyset_version")) {
    sql.exec("ALTER TABLE orchestrator_task_admission_receipts DROP COLUMN signer_keyset_version");
  }
}

function createCandidateV26KeysetShape(sql) {
  sql.exec(
    "CREATE TABLE orchestrator_admission_keyset_state (" +
      "singleton INTEGER PRIMARY KEY CHECK(singleton = 1), " +
      "version INTEGER NOT NULL CHECK(version > 0), " +
      "fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'), " +
      "updated_at INTEGER NOT NULL CHECK(updated_at > 0))",
  );
  if (!columnNames(sql, "orchestrator_task_admission_receipts").has("signer_keyset_version")) {
    sql.exec(
      "ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN signer_keyset_version INTEGER " +
        "CHECK(signer_keyset_version IS NULL OR signer_keyset_version > 0)",
    );
  }
  sql.exec(
    "CREATE TRIGGER orchestrator_admission_keyset_state_no_delete " +
      "BEFORE DELETE ON orchestrator_admission_keyset_state " +
      "BEGIN SELECT RAISE(ABORT, 'ADMISSION_KEYSET_STATE_IMMUTABLE'); END",
  );
  sql.exec(
    "CREATE TRIGGER orchestrator_admission_keyset_state_monotonic " +
      "BEFORE UPDATE ON orchestrator_admission_keyset_state " +
      "WHEN NEW.version < OLD.version OR " +
      "(NEW.version = OLD.version AND NEW.fingerprint <> OLD.fingerprint) " +
      "BEGIN SELECT RAISE(ABORT, 'ADMISSION_KEYSET_VERSION_ROLLBACK'); END",
  );
  sql.exec(
    "INSERT INTO orchestrator_admission_keyset_state(singleton, version, fingerprint, updated_at) " +
      "VALUES(1, 7, ?, 700)",
    "a".repeat(64),
  );
  sql.exec(
    "UPDATE orchestrator_schema_migrations SET description=? WHERE version=26",
    KEYSET_V26_DESCRIPTION,
  );
  sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version=27");
}

function expectLeaseRenewalIntegrity(sql) {
  expect(tableExists(sql, "orchestrator_lease_renewal_receipts")).toBe(true);
  expect(indexExists(sql, "orchestrator_lease_renewal_receipts_by_scope")).toBe(true);
  const names = triggerNames(sql);
  for (const name of LEASE_TRIGGERS) expect(names.has(name), name).toBe(true);
}

function expectAdmissionKeysetIntegrity(sql) {
  expect(tableExists(sql, "orchestrator_admission_keyset_state")).toBe(true);
  expect(columnNames(sql, "orchestrator_task_admission_receipts").has("signer_keyset_version")).toBe(true);
  const names = triggerNames(sql);
  for (const name of KEYSET_TRIGGERS) expect(names.has(name), name).toBe(true);
}

function expectMigration(sql, version, descriptionIncludes) {
  const rows = sql.exec(
    "SELECT version, description FROM orchestrator_schema_migrations WHERE version=?",
    version,
  ).toArray();
  expect(rows).toHaveLength(1);
  if (descriptionIncludes) expect(rows[0].description).toContain(descriptionIncludes);
}


function expectLedgerCorruption(instance, sql, migrationVersion, expectedMarkerCount) {
  let error;
  try {
    instance.ensureSchema();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error.code).toBe("LEDGER_SCHEMA_CORRUPT");
  expect(tableExists(sql, "orchestrator_lease_renewal_receipts")).toBe(false);
  expect(sql.exec(
    "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version=?",
    migrationVersion,
  ).one().count).toBe(expectedMarkerCount);
}


describe("OrchestratorLedger v26/v27 migration identity reconciliation", () => {
  it("upgrades a pre-v26 database to both capabilities without fabricating receipts or keyset rows", async () => {
    const ledger = ledgerFor("migration-v26-v27-pre-v26");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);
      dropAdmissionKeysetObjects(sql);
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version IN (26, 27)");

      instance.ensureSchema();

      expectLeaseRenewalIntegrity(sql);
      expectAdmissionKeysetIntegrity(sql);
      expectMigration(sql, 26, "Lease-renewal");
      expectMigration(sql, 27, "Platform Admission key trust state");
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts").one().count).toBe(0);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_admission_keyset_state").one().count).toBe(0);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 27 });
    });
  });

  it("preserves every field of a consumed Lease-renewal receipt when upgrading a v26 Lease database to v27", async () => {
    const ledger = ledgerFor("migration-v26-v27-preserve-consumed-lease-receipt");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const taskId = "migration-preserve-lease-receipt-task";
      const createdAt = Date.now();
      await createTaskWithAdmission(instance, {
        task: {
          taskId,
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          state: "SCHEDULED",
          version: 1,
          createdAt,
          updatedAt: createdAt,
          executorId: WORKER_ID,
          agentRound: 0,
        },
        idempotencyKey: "migration-preserve-" + taskId,
        inputHash: "d".repeat(64),
        now: createdAt,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });

      const claimNow = createdAt + 100;
      const claimOperationId = "claim-" + taskId;
      const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID,
        operation: "claimTask",
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        taskId,
        claimOperationId,
        nowMs: claimNow,
      });
      const claimClock = vi.spyOn(Date, "now").mockReturnValue(claimNow);
      let claimed;
      try {
        claimed = await instance.claimTask({
          taskId,
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          workerId: WORKER_ID,
          workerAssertion: claimAssertion,
          claimOperationId,
          leaseMs: 30_000,
          now: claimNow,
        });
      } finally {
        claimClock.mockRestore();
      }
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const renewNow = claimNow + 100;
      const renewalOperationId = "renewal-operation-" + taskId;
      const renewalAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID,
        operation: "renewLease",
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        taskId,
        nowMs: renewNow,
      });
      const renewalClock = vi.spyOn(Date, "now").mockReturnValue(renewNow);
      let renewed;
      try {
        renewed = await instance.renewLease({
          taskId,
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          workerId: WORKER_ID,
          workerAssertion: renewalAssertion,
          leaseGeneration: 1,
          leaseMs: 60_000,
          renewalOperationId,
          now: renewNow,
        });
      } finally {
        renewalClock.mockRestore();
      }
      expect(renewed, JSON.stringify(renewed)).toMatchObject({
        renewed: true,
        replay: false,
        leaseGeneration: 1,
        renewalOperationId,
      });

      const receiptColumns = [
        "lease_renewal_reservation_id",
        "permit_jti",
        "request_digest",
        "permit_digest",
        "tenant_id",
        "project_id",
        "task_id",
        "principal_id",
        "membership_id",
        "membership_version",
        "worker_id",
        "action",
        "task_digest",
        "task_version",
        "task_state",
        "lease_generation",
        "observed_lease_until",
        "lease_ms",
        "renewal_operation_id",
        "renewed_lease_until",
        "permit_issued_at",
        "permit_expires_at",
        "consumed_at",
      ];
      const selectReceiptSnapshot = () => sql.exec(
        "SELECT " + receiptColumns.join(", ") +
          " FROM orchestrator_lease_renewal_receipts ORDER BY lease_renewal_reservation_id",
      ).toArray();
      const before = selectReceiptSnapshot();
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        lease_renewal_reservation_id: renewed.leaseRenewalReservationId,
        permit_jti: renewed.permitJti,
        tenant_id: TENANT_ID,
        project_id: PROJECT_ID,
        task_id: taskId,
        worker_id: WORKER_ID,
        renewal_operation_id: renewalOperationId,
      });

      // Reconstruct the current-parent v26 shape: preserve the complete,
      // consumed Lease history while removing only the v27 Admission objects.
      expectMigration(sql, 26, "Lease-renewal");
      dropAdmissionKeysetObjects(sql);
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version=27");
      expectLeaseRenewalIntegrity(sql);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts").one().count).toBe(1);

      instance.ensureSchema();

      expectLeaseRenewalIntegrity(sql);
      expectAdmissionKeysetIntegrity(sql);
      expectMigration(sql, 26, "Lease-renewal");
      expectMigration(sql, 27, "Platform Admission key trust state");
      expect(selectReceiptSnapshot()).toEqual(before);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 27 });
    });
  });

  it("upgrades a current-parent v26 database by adding only Admission keyset v27", async () => {
    const ledger = ledgerFor("migration-v26-v27-parent-v26");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropAdmissionKeysetObjects(sql);
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version=27");

      expectMigration(sql, 26, "Lease-renewal");
      expectLeaseRenewalIntegrity(sql);

      instance.ensureSchema();

      expectLeaseRenewalIntegrity(sql);
      expectAdmissionKeysetIntegrity(sql);
      expectMigration(sql, 27, "Platform Admission key trust state");
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts").one().count).toBe(0);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 27 });
    });
  });

  it("fails closed when a Lease-v26 marker loses all Lease artifacts despite complete Admission keyset state", async () => {
    const ledger = ledgerFor("migration-v26-v27-missing-lease-artifacts");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);

      expectMigration(sql, 26, "Lease-renewal");
      expectAdmissionKeysetIntegrity(sql);

      expectLedgerCorruption(instance, sql, 26, 1);
    });
  });

  it("recognizes the legacy candidate-v26 keyset shape and adds Lease receipts without losing keyset state", async () => {
    const ledger = ledgerFor("migration-v26-v27-candidate-v26");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);
      dropAdmissionKeysetObjects(sql);
      createCandidateV26KeysetShape(sql);

      instance.ensureSchema();

      expectLeaseRenewalIntegrity(sql);
      expectAdmissionKeysetIntegrity(sql);
      expectMigration(sql, 26, "Lease-renewal");
      expectMigration(sql, 27, "Platform Admission key trust state");
      expect(sql.exec(
        "SELECT singleton, version, fingerprint, updated_at FROM orchestrator_admission_keyset_state",
      ).toArray()).toEqual([{
        singleton: 1,
        version: 7,
        fingerprint: "a".repeat(64),
        updated_at: 700,
      }]);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_lease_renewal_receipts").one().count).toBe(0);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 27 });
    });
  });

  it("fails closed if Lease artifacts disappear after the one-time legacy v26 repair", async () => {
    const ledger = ledgerFor("migration-v26-v27-repaired-legacy-artifacts-missing");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);
      dropAdmissionKeysetObjects(sql);
      createCandidateV26KeysetShape(sql);

      instance.ensureSchema();

      expectMigration(sql, 27, "Platform Admission key trust state");
      expectLeaseRenewalIntegrity(sql);
      dropLeaseRenewalObjects(sql);

      expectLedgerCorruption(instance, sql, 27, 1);
    });
  });

  it("does not re-enter legacy v26 repair if the v27 marker is lost after repair", async () => {
    const ledger = ledgerFor("migration-v26-v27-lost-canonical-marker");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);
      dropAdmissionKeysetObjects(sql);
      createCandidateV26KeysetShape(sql);

      instance.ensureSchema();

      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version=27");
      dropLeaseRenewalObjects(sql);

      expectLedgerCorruption(instance, sql, 27, 0);
    });
  });


  it("rejects a legacy v26 description after canonical v27 marker exists", async () => {
    const ledger = ledgerFor("migration-v26-v27-legacy-description-after-canonical-marker");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);
      dropAdmissionKeysetObjects(sql);
      createCandidateV26KeysetShape(sql);
      instance.ensureSchema();

      const legacyDescription =
        "Persist monotonic Platform Admission key trust state and signer keyset version in every Admission Receipt";
      sql.exec(
        "UPDATE orchestrator_schema_migrations SET description=? WHERE version=26",
        legacyDescription,
      );
      expectLeaseRenewalIntegrity(sql);
      expectMigration(sql, 27, "Platform Admission key trust state");

      let error;
      try {
        instance.ensureSchema();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe("LEDGER_SCHEMA_CORRUPT");
      expectLeaseRenewalIntegrity(sql);
      expect(sql.exec(
        "SELECT description FROM orchestrator_schema_migrations WHERE version=26",
      ).one().description).toBe(legacyDescription);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version=27",
      ).one().count).toBe(1);
    });
  });

  it("repeats initialization idempotently after both v26 and v27 are complete", async () => {
    const ledger = ledgerFor("migration-v26-v27-repeat");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      instance.ensureSchema();
      instance.ensureSchema();

      expectLeaseRenewalIntegrity(sql);
      expectAdmissionKeysetIntegrity(sql);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version IN (26, 27)",
      ).one().count).toBe(2);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 27 });
    });
  });

  it("fails closed when the Lease-renewal scope index has the correct name but the wrong definition", async () => {
    const ledger = ledgerFor("migration-v26-v27-wrong-lease-index");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX orchestrator_lease_renewal_receipts_by_scope");
      sql.exec(
        "CREATE INDEX orchestrator_lease_renewal_receipts_by_scope " +
          "ON orchestrator_lease_renewal_receipts(task_id)",
      );

      let error;
      try {
        instance.ensureSchema();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe("LEDGER_SCHEMA_CORRUPT");
    });
  });

  it("fails closed when a Lease-renewal immutability trigger keeps its name but loses its guard", async () => {
    const ledger = ledgerFor("migration-v26-v27-wrong-lease-trigger");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_lease_renewal_receipts_no_update");
      sql.exec(
        "CREATE TRIGGER orchestrator_lease_renewal_receipts_no_update " +
          "BEFORE UPDATE ON orchestrator_lease_renewal_receipts " +
          "BEGIN SELECT 1; END",
      );

      let error;
      try {
        instance.ensureSchema();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe("LEDGER_SCHEMA_CORRUPT");
    });
  });

  it("fails closed when the legacy candidate-v26 marker exists but keyset guards are incomplete", async () => {
    const ledger = ledgerFor("migration-v26-v27-partial-candidate-v26");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      dropLeaseRenewalObjects(sql);
      dropAdmissionKeysetObjects(sql);
      createCandidateV26KeysetShape(sql);
      sql.exec("DROP TRIGGER orchestrator_admission_keyset_state_monotonic");

      let error;
      try {
        instance.ensureSchema();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe("LEDGER_SCHEMA_CORRUPT");
      expect(tableExists(sql, "orchestrator_lease_renewal_receipts")).toBe(false);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_schema_migrations WHERE version=27",
      ).one().count).toBe(0);
    });
  });
});
