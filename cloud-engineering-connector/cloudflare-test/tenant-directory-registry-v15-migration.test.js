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
    "WHEN OLD.claim_request_digest IS NOT NEW.claim_request_digest OR " +
    "OLD.claim_assertion_jti IS NOT NEW.claim_assertion_jti " +
    "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
  );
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
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 14 });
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
      downgradeToKnownV14Pr631(sql);
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 14 });
      instance.ensureSchema();
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 15 });
      expectV15Shape(sql);
    });
  });

  it("rejects a partial v14 hybrid without writing a v15 migration marker", async () => {
    await withDirectory("tenant-registry-v15-unknown-hybrid", (instance, sql) => {
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_no_update");
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_no_delete");
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_no_replace");
      sql.exec("DROP TRIGGER " + CLAIM_EVENTS + "_insert_guard");
      sql.exec("DROP TABLE " + CLAIM_EVENTS);
      sql.exec("DROP TRIGGER " + OUTBOX + "_update_guard");
      sql.exec("ALTER TABLE " + OUTBOX + " DROP COLUMN claim_principal");
      expect(() => instance.ensureSchema()).toThrow();
      expect(Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_schema_migrations WHERE version=15",
      ).one().count)).toBe(0);
    });
  });
});
