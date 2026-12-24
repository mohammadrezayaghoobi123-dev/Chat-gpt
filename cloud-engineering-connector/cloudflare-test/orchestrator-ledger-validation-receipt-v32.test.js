import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function expectTamperedV32TrustTriggerToFailClosed(ledgerName, triggerName, replacementDdl) {
  const ledger = ledgerFor(ledgerName);
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("DROP TRIGGER " + triggerName);
    sql.exec(replacementDdl);
    expect(instance.ping()).toMatchObject({
      ok: false,
      storage: { validationReceiptIntegrity: false },
    });
    expect(() => instance.ensureSchema()).toThrowError(expect.objectContaining({
      code: "LEDGER_SCHEMA_CORRUPT",
    }));
  });
}

const POLICY_FINGERPRINT = "a".repeat(64);
const RECEIPT_DIGEST = "b".repeat(64);
const EVIDENCE_DIGEST = "c".repeat(64);

describe("OrchestratorLedger validation receipt schema v32", () => {
  it("creates and reports the durable validation trust-boundary tables", async () => {
    const ledger = ledgerFor("validation-schema-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const tables = new Set(sql.exec("SELECT name FROM sqlite_master WHERE type='table'").toArray().map(row => row.name));
      expect(instance.ping().schemaVersion).toBe(34);
      expect(instance.ping().storage.validationReceiptIntegrity).toBe(true);
      expect(tables.has("orchestrator_validation_key_policy_high_water")).toBe(true);
      expect(tables.has("orchestrator_validation_receipts")).toBe(true);
      expect(tables.has("orchestrator_validation_receipt_consumptions")).toBe(true);
    });
  });

  it("enforces monotonic, non-replaceable, non-deletable Validation key-policy high-water", async () => {
    const ledger = ledgerFor("validation-key-policy-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_validation_key_policy_high_water " +
        "(singleton_id, policy_revision, policy_fingerprint, active_kid, verify_only_until, observed_at) " +
        "VALUES (1, 1, ?, 'validator-key-1', 0, 100)",
        POLICY_FINGERPRINT,
      );
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_key_policy_high_water SET policy_revision=1, observed_at=101 WHERE singleton_id=1",
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_key_policy_high_water SET policy_revision=0 WHERE singleton_id=1",
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_key_policy_high_water " +
        "SET policy_revision=2, observed_at=102 WHERE singleton_id=1",
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_key_policy_high_water " +
        "SET policy_revision=2, policy_fingerprint=?, active_kid='validator-key-2', " +
        "verify_only_kid='validator-key-2', verify_only_until=1000, observed_at=102 WHERE singleton_id=1",
        "d".repeat(64),
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_validation_key_policy_high_water WHERE singleton_id=1",
      )).toThrow();
      expect(() => sql.exec(
        "INSERT INTO orchestrator_validation_key_policy_high_water " +
        "(singleton_id, policy_revision, policy_fingerprint, active_kid, verify_only_until, observed_at) " +
        "VALUES (1, 2, ?, 'validator-key-2', 0, 102)",
        "d".repeat(64),
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_key_policy_high_water " +
        "SET policy_revision=2, verify_only_kid=NULL, verify_only_until=1000, observed_at=102 WHERE singleton_id=1",
      )).toThrow();
      sql.exec(
        "UPDATE orchestrator_validation_key_policy_high_water " +
        "SET policy_revision=2, policy_fingerprint=?, active_kid='validator-key-2', " +
        "verify_only_kid='validator-key-1', verify_only_until=1000, observed_at=102 " +
        "WHERE singleton_id=1",
        "e".repeat(64),
      );
      expect(sql.exec(
        "SELECT policy_revision, active_kid, verify_only_kid, verify_only_until " +
        "FROM orchestrator_validation_key_policy_high_water WHERE singleton_id=1",
      ).one()).toEqual({
        policy_revision: 2,
        active_kid: "validator-key-2",
        verify_only_kid: "validator-key-1",
        verify_only_until: 1000,
      });
    });
  });

  it("stores immutable scoped receipts and one-time consumption identities", async () => {
    const ledger = ledgerFor("validation-receipt-append-only-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_validation_receipts " +
        "(jti, receipt_sha256, key_id, key_policy_revision, environment, task_id, tenant_id, project_id, " +
        "task_version, lease_generation, evidence_digest, registry_revision, membership_revision, issued_at, expires_at, recorded_at) " +
        "VALUES (?, ?, 'validator-key-1', 1, 'staging', 'task-1', 'tenant-1', 'project-1', 4, 2, ?, 7, 9, 100, 160, 101)",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        RECEIPT_DIGEST,
        EVIDENCE_DIGEST,
      );
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_receipts SET task_version=5 WHERE jti=?",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_validation_receipts WHERE jti=?",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      )).toThrow();
      expect(() => sql.exec(
        "INSERT INTO orchestrator_validation_receipts " +
        "(jti, receipt_sha256, key_id, key_policy_revision, environment, task_id, tenant_id, project_id, " +
        "task_version, lease_generation, evidence_digest, registry_revision, membership_revision, issued_at, expires_at, recorded_at) " +
        "VALUES (?, ?, 'validator-key-1', 1, 'staging', 'task-1', 'tenant-1', 'project-1', 4, 2, ?, 7, 9, 100, 160, 101)",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        RECEIPT_DIGEST,
        EVIDENCE_DIGEST,
      )).toThrow();
      sql.exec(
        "INSERT INTO orchestrator_validation_receipt_consumptions " +
        "(jti, task_id, tenant_id, project_id, consumed_at, resulting_task_version, outbox_event_id, audit_event_id) " +
        "VALUES (?, 'task-1', 'tenant-1', 'project-1', 110, 5, 'outbox-1', 'audit-1')",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      );
      expect(() => sql.exec(
        "INSERT INTO orchestrator_validation_receipt_consumptions " +
        "(jti, task_id, tenant_id, project_id, consumed_at, resulting_task_version, outbox_event_id, audit_event_id) " +
        "VALUES (?, 'task-1', 'tenant-1', 'project-1', 111, 6, 'outbox-2', 'audit-2')",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_receipt_consumptions SET consumed_at=112 WHERE jti=?",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_validation_receipt_consumptions WHERE jti=?",
        "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      )).toThrow();
    });
  });

  it("rejects consumption when receipt tenant/project scope or expiry does not match", async () => {
    const ledger = ledgerFor("validation-consumption-scope-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_validation_receipts " +
        "(jti, receipt_sha256, key_id, key_policy_revision, environment, task_id, tenant_id, project_id, " +
        "task_version, lease_generation, evidence_digest, registry_revision, membership_revision, issued_at, expires_at, recorded_at) " +
        "VALUES (?, ?, 'validator-key-1', 1, 'staging', 'task-1', 'tenant-1', 'project-1', 4, 2, ?, 7, 9, 100, 160, 101)",
        "mbv-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        RECEIPT_DIGEST,
        EVIDENCE_DIGEST,
      );
      expect(() => sql.exec(
        "INSERT INTO orchestrator_validation_receipt_consumptions " +
        "(jti, task_id, tenant_id, project_id, consumed_at, resulting_task_version, outbox_event_id, audit_event_id) " +
        "VALUES (?, 'task-1', 'tenant-evil', 'project-1', 110, 5, 'outbox-evil', 'audit-evil')",
        "mbv-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      )).toThrow();
      expect(() => sql.exec(
        "INSERT INTO orchestrator_validation_receipt_consumptions " +
        "(jti, task_id, tenant_id, project_id, consumed_at, resulting_task_version, outbox_event_id, audit_event_id) " +
        "VALUES (?, 'task-1', 'tenant-1', 'project-1', 161, 5, 'outbox-expired', 'audit-expired')",
        "mbv-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      )).toThrow();
    });
  });

  it("rejects SQLite REPLACE from overwriting key policy, receipt, and consumption identities", async () => {
    const ledger = ledgerFor("validation-no-replace-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_validation_key_policy_high_water " +
        "(singleton_id, policy_revision, policy_fingerprint, active_kid, verify_only_until, observed_at) " +
        "VALUES (1, 1, ?, 'validator-key-1', 0, 100)",
        POLICY_FINGERPRINT,
      );
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_validation_key_policy_high_water " +
        "(singleton_id, policy_revision, policy_fingerprint, active_kid, verify_only_until, observed_at) " +
        "VALUES (1, 2, ?, 'validator-key-2', 0, 101)",
        "d".repeat(64),
      )).toThrow();

      sql.exec(
        "INSERT INTO orchestrator_validation_receipts " +
        "(jti, receipt_sha256, key_id, key_policy_revision, environment, task_id, tenant_id, project_id, " +
        "task_version, lease_generation, evidence_digest, registry_revision, membership_revision, issued_at, expires_at, recorded_at) " +
        "VALUES (?, ?, 'validator-key-1', 1, 'staging', 'task-1', 'tenant-1', 'project-1', 4, 2, ?, 7, 9, 100, 160, 101)",
        "mbv-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        RECEIPT_DIGEST,
        EVIDENCE_DIGEST,
      );
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_validation_receipts " +
        "(jti, receipt_sha256, key_id, key_policy_revision, environment, task_id, tenant_id, project_id, " +
        "task_version, lease_generation, evidence_digest, registry_revision, membership_revision, issued_at, expires_at, recorded_at) " +
        "VALUES (?, ?, 'validator-key-1', 1, 'staging', 'task-1', 'tenant-1', 'project-1', 4, 2, ?, 7, 9, 100, 160, 101)",
        "mbv-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        "d".repeat(64),
        EVIDENCE_DIGEST,
      )).toThrow();
      sql.exec(
        "INSERT INTO orchestrator_validation_receipt_consumptions " +
        "(jti, task_id, tenant_id, project_id, consumed_at, resulting_task_version, outbox_event_id, audit_event_id) " +
        "VALUES (?, 'task-1', 'tenant-1', 'project-1', 110, 5, 'outbox-1', 'audit-1')",
        "mbv-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
      );
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO orchestrator_validation_receipt_consumptions " +
        "(jti, task_id, tenant_id, project_id, consumed_at, resulting_task_version, outbox_event_id, audit_event_id) " +
        "VALUES (?, 'task-1', 'tenant-1', 'project-1', 111, 6, 'outbox-2', 'audit-2')",
        "mbv-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
      )).toThrow();
      instance.ensureSchema();
      expect(instance.ping().schemaVersion).toBe(34);
    });
  });

  it("fails closed when v32 trust-boundary triggers retain expected phrases but add bypass conditions", async () => {
    await expectTamperedV32TrustTriggerToFailClosed(
      "validation-v32-key-policy-bypass",
      "orchestrator_validation_key_policy_high_water_monotonic",
      `CREATE TRIGGER orchestrator_validation_key_policy_high_water_monotonic
       BEFORE UPDATE ON orchestrator_validation_key_policy_high_water
       WHEN 0 AND (NEW.singleton_id != OLD.singleton_id OR
         NEW.policy_revision <= OLD.policy_revision OR
         NEW.observed_at <= OLD.observed_at)
       BEGIN SELECT RAISE(ABORT, 'validation key-policy high-water must increase'); END`,
    );
    await expectTamperedV32TrustTriggerToFailClosed(
      "validation-v32-receipt-update-bypass",
      "orchestrator_validation_receipts_no_update",
      `CREATE TRIGGER orchestrator_validation_receipts_no_update
       BEFORE UPDATE ON orchestrator_validation_receipts
       WHEN 0
       BEGIN SELECT RAISE(ABORT, 'validation receipts are immutable'); END`,
    );
    await expectTamperedV32TrustTriggerToFailClosed(
      "validation-v32-consumption-guard-bypass",
      "orchestrator_validation_receipt_consumptions_insert_guard",
      `CREATE TRIGGER orchestrator_validation_receipt_consumptions_insert_guard
       BEFORE INSERT ON orchestrator_validation_receipt_consumptions
       WHEN 0 AND NOT EXISTS (
         SELECT 1 FROM orchestrator_validation_receipts AS receipt
         WHERE receipt.jti = NEW.jti
           AND receipt.task_id = NEW.task_id
           AND receipt.tenant_id = NEW.tenant_id
           AND receipt.project_id = NEW.project_id
           AND receipt.task_version + 1 = NEW.resulting_task_version
           AND NEW.consumed_at BETWEEN receipt.issued_at AND receipt.expires_at
       )
       BEGIN SELECT RAISE(ABORT, 'validation receipt consumption does not match an unexpired receipt'); END`,
    );
    await expectTamperedV32TrustTriggerToFailClosed(
      "validation-v32-consumption-replace-bypass",
      "orchestrator_validation_receipt_consumptions_no_replace",
      `CREATE TRIGGER orchestrator_validation_receipt_consumptions_no_replace
       BEFORE INSERT ON orchestrator_validation_receipt_consumptions
       WHEN EXISTS (
         SELECT 1 FROM orchestrator_validation_receipt_consumptions WHERE jti = NEW.jti
       ) AND 0
       BEGIN SELECT RAISE(ABORT, 'validation receipt JTI can only be consumed once'); END`,
    );
  });

  it("fails readiness when a Validation receipt table loses its required CHECK constraints", async () => {
    const ledger = ledgerFor("validation-table-tamper-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("ALTER TABLE orchestrator_validation_receipts RENAME TO orchestrator_validation_receipts_tampered");
      sql.exec("CREATE TABLE orchestrator_validation_receipts (jti TEXT PRIMARY KEY, receipt_sha256 TEXT)");
      expect(instance.ping().ok).toBe(false);
      expect(() => instance.ensureSchema()).toThrowError(expect.objectContaining({
        code: "LEDGER_SCHEMA_CORRUPT",
      }));
    });
  });

  it("fails readiness when a named Validation receipt immutability trigger is weakened", async () => {
    const ledger = ledgerFor("validation-trigger-tamper-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_validation_receipts_no_update");
      sql.exec(
        "CREATE TRIGGER orchestrator_validation_receipts_no_update " +
        "BEFORE UPDATE ON orchestrator_validation_receipts BEGIN SELECT 1; END",
      );
      expect(instance.ping().ok).toBe(false);
      expect(() => instance.ensureSchema()).toThrowError(expect.objectContaining({
        code: "LEDGER_SCHEMA_CORRUPT",
      }));
    });
  });

  it("does not silently recreate a missing v32 integrity trigger after migration", async () => {
    const ledger = ledgerFor("validation-missing-trigger-v32");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_validation_receipts_no_delete");
      expect(instance.ping().ok).toBe(false);
      expect(() => instance.ensureSchema()).toThrowError(expect.objectContaining({
        code: "LEDGER_SCHEMA_CORRUPT",
      }));
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name='orchestrator_validation_receipts_no_delete'",
      ).toArray()).toHaveLength(0);
    });
  });

  it("fails closed when v32 is recorded but a required trust-boundary table is missing", async () => {
    const ledger = ledgerFor("validation-schema-v32-corruption");
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec("DROP TABLE orchestrator_validation_receipts");
      expect(() => instance.ensureSchema()).toThrowError(expect.objectContaining({
        code: "LEDGER_SCHEMA_CORRUPT",
      }));
    });
  });
});
