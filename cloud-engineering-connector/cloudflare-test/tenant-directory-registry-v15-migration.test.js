import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const OUTBOX = "tenant_directory_registry_operation_outbox";
const CLAIM_EVENTS = "tenant_directory_registry_operation_claim_events";

async function withDirectory(tenantId, callback) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  return runInDurableObject(stub, async instance => callback(instance, instance.ctx.storage.sql));
}

function columns(sql, table) {
  return sql.exec("PRAGMA table_info(" + table + ")").toArray().map(row => row.name);
}

function objectNames(sql, type, names) {
  const placeholders = names.map(() => "?").join(",");
  return sql.exec(
    "SELECT name FROM sqlite_master WHERE type=? AND name IN (" + placeholders + ") ORDER BY name",
    type, ...names,
  ).toArray().map(row => row.name);
}

function dropColumnIfPresent(sql, table, column) {
  if (columns(sql, table).includes(column)) sql.exec("ALTER TABLE " + table + " DROP COLUMN " + column);
}

function downgradeV15ToV14Pr618(sql) {
  const version = Number(sql.exec(
    "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
  ).one().version);
  if (version < 15) return;
  for (const name of [
    "tenant_directory_registry_claim_migration_evidence_no_update",
    "tenant_directory_registry_claim_migration_evidence_no_delete",
    "tenant_directory_registry_claim_migration_evidence_no_replace",
    CLAIM_EVENTS + "_no_update", CLAIM_EVENTS + "_no_delete",
    CLAIM_EVENTS + "_no_replace", CLAIM_EVENTS + "_insert_guard",
  ]) sql.exec("DROP TRIGGER IF EXISTS " + name);
  for (const name of [
    "tenant_directory_registry_outbox_claim_request_unique",
    "tenant_directory_registry_outbox_claim_jti_unique",
    "tenant_directory_registry_claim_events_by_jti",
  ]) sql.exec("DROP INDEX IF EXISTS " + name);
  sql.exec("DROP TRIGGER IF EXISTS " + OUTBOX + "_update_guard");
  sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_claim_migration_evidence");
  dropColumnIfPresent(sql, OUTBOX, "claim_request_digest");
  dropColumnIfPresent(sql, OUTBOX, "claim_assertion_jti");
  dropColumnIfPresent(sql, CLAIM_EVENTS, "project_id");
  dropColumnIfPresent(sql, CLAIM_EVENTS, "task_id");
  dropColumnIfPresent(sql, CLAIM_EVENTS, "claim_request_digest");
  dropColumnIfPresent(sql, CLAIM_EVENTS, "claim_assertion_jti");
  dropColumnIfPresent(sql, CLAIM_EVENTS, "provenance_status");
  dropColumnIfPresent(sql, CLAIM_EVENTS, "provenance_version");
  sql.exec(
    "CREATE TRIGGER " + CLAIM_EVENTS + "_no_update BEFORE UPDATE ON " + CLAIM_EVENTS +
    " BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY'); END",
  );
  sql.exec(
    "CREATE TRIGGER " + CLAIM_EVENTS + "_no_delete BEFORE DELETE ON " + CLAIM_EVENTS +
    " BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_APPEND_ONLY'); END",
  );
  sql.exec(
    "CREATE TRIGGER " + CLAIM_EVENTS + "_no_replace BEFORE INSERT ON " + CLAIM_EVENTS +
    " WHEN EXISTS(SELECT 1 FROM " + CLAIM_EVENTS + " WHERE outbox_id=NEW.outbox_id AND claim_generation=NEW.claim_generation)" +
    " BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_CONFLICT'); END",
  );
  sql.exec(
    "CREATE TRIGGER " + CLAIM_EVENTS + "_insert_guard BEFORE INSERT ON " + CLAIM_EVENTS +
    " BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_CLAIM_EVENT_SCOPE_MISMATCH'); END",
  );
  sql.exec(
    "CREATE TRIGGER " + OUTBOX + "_update_guard BEFORE UPDATE ON " + OUTBOX + " " +
    "WHEN OLD.outbox_id<>NEW.outbox_id OR OLD.operation_id<>NEW.operation_id OR " +
    "OLD.attempt_number<>NEW.attempt_number OR OLD.created_at<>NEW.created_at OR " +
    "NEW.claim_generation<OLD.claim_generation OR NEW.attempt_count<OLD.attempt_count OR " +
    "NOT ((OLD.delivery_state='READY' AND NEW.delivery_state='LEASED' AND " +
    "NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1 AND " +
    "NEW.claim_request_id IS NOT NULL AND NEW.claim_principal='orchestrator-ledger' AND " +
    "NEW.lease_until>NEW.updated_at) OR " +
    "(OLD.delivery_state='LEASED' AND NEW.delivery_state='LEASED' AND OLD.lease_until<=NEW.updated_at AND " +
    "NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1) OR " +
    "(OLD.delivery_state='LEASED' AND NEW.delivery_state IN ('ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD') AND " +
    "NEW.claim_generation=OLD.claim_generation AND NEW.attempt_count=OLD.attempt_count AND " +
    "NEW.claim_request_id=OLD.claim_request_id AND NEW.claim_principal=OLD.claim_principal)) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
  );
  sql.exec("DROP TRIGGER IF EXISTS tenant_directory_schema_migrations_no_delete");
  sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=15");
  sql.exec(
    "CREATE TRIGGER tenant_directory_schema_migrations_no_delete BEFORE DELETE ON tenant_directory_schema_migrations " +
    "BEGIN SELECT RAISE(ABORT, 'tenant directory schema migrations are append-only'); END",
  );
}

function downgradeToKnownV14Pr631(sql) {
  for (const name of [
    CLAIM_EVENTS + "_no_update",
    CLAIM_EVENTS + "_no_delete",
    CLAIM_EVENTS + "_no_replace",
    CLAIM_EVENTS + "_insert_guard",
  ]) sql.exec("DROP TRIGGER IF EXISTS " + name);
  sql.exec("DROP TABLE " + CLAIM_EVENTS);
  sql.exec("DROP TRIGGER " + OUTBOX + "_update_guard");
  sql.exec("ALTER TABLE " + OUTBOX + " DROP COLUMN claim_principal");
  sql.exec(
    "ALTER TABLE " + OUTBOX + " ADD COLUMN claim_request_digest TEXT " +
    "CHECK(claim_request_digest IS NULL OR (length(claim_request_digest)=64 AND claim_request_digest NOT GLOB '*[^0-9a-f]*'))",
  );
  sql.exec(
    "ALTER TABLE " + OUTBOX + " ADD COLUMN claim_assertion_jti TEXT " +
    "CHECK(claim_assertion_jti IS NULL OR length(claim_assertion_jti) BETWEEN 1 AND 160)",
  );
  sql.exec(
    "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_request_unique " +
    "ON " + OUTBOX + "(tenant_id, claim_request_id) WHERE claim_request_id IS NOT NULL",
  );
  sql.exec(
    "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_jti_unique " +
    "ON " + OUTBOX + "(claim_assertion_jti) WHERE claim_assertion_jti IS NOT NULL",
  );
  sql.exec(
    "CREATE TRIGGER " + OUTBOX + "_update_guard BEFORE UPDATE ON " + OUTBOX + " " +
    "WHEN OLD.outbox_id<>NEW.outbox_id OR OLD.operation_id<>NEW.operation_id OR " +
    "OLD.attempt_number<>NEW.attempt_number OR OLD.tenant_id<>NEW.tenant_id OR " +
    "OLD.environment<>NEW.environment OR OLD.created_at<>NEW.created_at OR " +
    "OLD.next_attempt_at<>NEW.next_attempt_at OR NEW.claim_generation<OLD.claim_generation OR " +
    "NEW.attempt_count<OLD.attempt_count OR NEW.updated_at<OLD.updated_at OR NOT (" +
    "(OLD.delivery_state='READY' AND NEW.delivery_state='LEASED' AND " +
    "NEW.claim_generation=OLD.claim_generation+1 AND NEW.attempt_count=OLD.attempt_count+1 AND " +
    "OLD.lease_until IS NULL AND OLD.claim_request_id IS NULL AND OLD.claim_request_digest IS NULL AND " +
    "OLD.claim_assertion_jti IS NULL AND NEW.claim_request_id IS NOT NULL AND " +
    "NEW.claim_request_digest IS NOT NULL AND NEW.claim_assertion_jti IS NOT NULL AND NEW.lease_until IS NOT NULL AND " +
    "NEW.lease_until>NEW.updated_at) OR " +
    "(OLD.delivery_state='LEASED' AND NEW.delivery_state IN ('ACKNOWLEDGED','UNKNOWN','OPERATOR_HOLD') AND " +
    "NEW.claim_generation=OLD.claim_generation AND NEW.attempt_count=OLD.attempt_count AND " +
    "NEW.claim_request_id=OLD.claim_request_id AND NEW.claim_request_digest=OLD.claim_request_digest AND " +
    "NEW.claim_assertion_jti=OLD.claim_assertion_jti AND NEW.lease_until IS NULL)) " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
  );
}

function expectV14Pr618Shape(sql) {
  const outboxColumns = columns(sql, OUTBOX);
  expect(outboxColumns).toEqual(expect.arrayContaining(["claim_request_id", "claim_principal"]));
  expect(outboxColumns).not.toContain("claim_request_digest");
  expect(outboxColumns).not.toContain("claim_assertion_jti");
  expect(objectNames(sql, "table", [CLAIM_EVENTS])).toEqual([CLAIM_EVENTS]);
  const eventColumns = columns(sql, CLAIM_EVENTS);
  expect(eventColumns).toEqual(expect.arrayContaining([
    "claim_request_id", "claim_principal", "request_digest",
  ]));
  expect(eventColumns).not.toContain("project_id");
  expect(eventColumns).not.toContain("task_id");
  expect(eventColumns).not.toContain("claim_request_digest");
  expect(eventColumns).not.toContain("claim_assertion_jti");
  expect(objectNames(sql, "index", [
    "tenant_directory_registry_claim_events_by_request",
  ])).toEqual(["tenant_directory_registry_claim_events_by_request"]);
  expect(objectNames(sql, "trigger", [
    CLAIM_EVENTS + "_no_update",
    CLAIM_EVENTS + "_no_delete",
    CLAIM_EVENTS + "_no_replace",
    CLAIM_EVENTS + "_insert_guard",
  ])).toEqual([
    CLAIM_EVENTS + "_insert_guard",
    CLAIM_EVENTS + "_no_delete",
    CLAIM_EVENTS + "_no_replace",
    CLAIM_EVENTS + "_no_update",
  ]);
}

function expectV15Shape(sql) {
  const outboxColumns = columns(sql, OUTBOX);
  expect(outboxColumns).toEqual(expect.arrayContaining([
    "claim_request_id", "claim_request_digest", "claim_assertion_jti", "claim_principal",
  ]));
  expect(columns(sql, CLAIM_EVENTS)).toEqual(expect.arrayContaining([
    "claim_request_id", "request_digest", "claim_assertion_jti", "claim_principal",
    "provenance_status", "provenance_version",
  ]));
  expect(objectNames(sql, "table", ["tenant_directory_registry_claim_migration_evidence"]))
    .toEqual(["tenant_directory_registry_claim_migration_evidence"]);
  expect(objectNames(sql, "index", [
    "tenant_directory_registry_outbox_claim_request_unique",
    "tenant_directory_registry_outbox_claim_jti_unique",
    "tenant_directory_registry_claim_events_by_jti",
  ])).toEqual([
    "tenant_directory_registry_claim_events_by_jti",
    "tenant_directory_registry_outbox_claim_jti_unique",
    "tenant_directory_registry_outbox_claim_request_unique",
  ]);
  expect(Number(sql.exec(
    "SELECT COUNT(*) AS count FROM tenant_directory_schema_migrations WHERE version=15",
  ).one().count)).toBe(1);
}

describe("TenantDirectory Registry claim schema v15 dual-v14 migration", () => {
  it("upgrades the PR #618 v14 shape atomically to the canonical v15 schema", async () => {
    await withDirectory("tenant-registry-v15-from-618", async (instance, sql) => {
      downgradeV15ToV14Pr618(sql);
      expect(instance.ping()).toMatchObject({ schemaVersion: 14 });
      expectV14Pr618Shape(sql);
      instance.ensureSchema();
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 15 });
      expectV15Shape(sql);
      instance.ensureSchema();
      expect(Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_schema_migrations WHERE version=15",
      ).one().count)).toBe(1);
    });
  });

  it("recognizes the PR #631 v14 shape and converges it to the same canonical v15 schema", async () => {
    await withDirectory("tenant-registry-v15-from-631", async (instance, sql) => {
      downgradeV15ToV14Pr618(sql);
      downgradeToKnownV14Pr631(sql);
      expect(instance.ping()).toMatchObject({ schemaVersion: 14 });
      instance.ensureSchema();
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 15 });
      expectV15Shape(sql);
    });
  });

  it("rolls back every v15 DDL change and the migration marker when a schema-object conflict occurs", async () => {
    await withDirectory("tenant-registry-v15-atomic-rollback", (instance, sql) => {
      downgradeV15ToV14Pr618(sql);
      downgradeToKnownV14Pr631(sql);
      sql.exec(
        "CREATE VIEW tenant_directory_registry_claim_migration_evidence AS SELECT 1 AS marker",
      );
      expect(() => instance.ensureSchema()).toThrow();
      expect(Number(sql.exec(
        "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
      ).one().version)).toBe(14);
      expect(columns(sql, OUTBOX)).not.toContain("claim_principal");
      expect(objectNames(sql, "table", [CLAIM_EVENTS])).toEqual([]);
      expect(objectNames(sql, "table", ["tenant_directory_registry_claim_migration_evidence"]))
        .toEqual([]);
      expect(objectNames(sql, "view", ["tenant_directory_registry_claim_migration_evidence"]))
        .toEqual(["tenant_directory_registry_claim_migration_evidence"]);
    });
  });

  it("fails readiness when the migration evidence table loses a required provenance column", async () => {
    await withDirectory("tenant-registry-v15-corrupt-evidence", (instance, sql) => {
      for (const name of [
        "tenant_directory_registry_claim_migration_evidence_no_update",
        "tenant_directory_registry_claim_migration_evidence_no_delete",
        "tenant_directory_registry_claim_migration_evidence_no_replace",
      ]) sql.exec("DROP TRIGGER IF EXISTS " + name);
      sql.exec(
        "ALTER TABLE tenant_directory_registry_claim_migration_evidence DROP COLUMN source_shape",
      );
      expect(instance.ping()).toMatchObject({ ok: false, schemaVersion: 15 });
    });
  });

  it("rejects a partial v14 hybrid without writing a v15 migration marker", async () => {
    await withDirectory("tenant-registry-v15-unknown-hybrid", (instance, sql) => {
      downgradeV15ToV14Pr618(sql);
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_no_update");
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_no_delete");
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_no_replace");
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_insert_guard");
      sql.exec("DROP TABLE " + CLAIM_EVENTS);
      sql.exec("DROP TRIGGER " + OUTBOX + "_update_guard");
      sql.exec("ALTER TABLE " + OUTBOX + " DROP COLUMN claim_principal");
      const before = sql.exec(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ).toArray();
      let migrationError = null;
      try {
        instance.ensureSchema();
      } catch (error) {
        migrationError = error;
      }
      expect(migrationError).toMatchObject({ code: "TENANT_DIRECTORY_SCHEMA_UNSUPPORTED" });
      expect(instance.ping()).toMatchObject({ ok: false, schemaVersion: 14 });
      expect(sql.exec(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      ).toArray()).toEqual(before);
      expect(Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_schema_migrations WHERE version=15",
      ).one().count)).toBe(0);
    });
  });
});
