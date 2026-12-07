import { DurableObject } from "cloudflare:workers";
import { verifyTenantRegistryAssertion } from "./identity/tenant-registry-assertion.js";

const SCHEMA_VERSION = 2;
const ENVIRONMENTS = new Set(["staging", "production"]);
const REQUIRED_TABLES = [
  "tenant_registry_schema_migrations",
  "tenant_registry_metadata",
  "tenant_registry_tenants",
  "tenant_registry_events",
  "tenant_registry_assertion_jtis",
  "tenant_registry_change_receipts",
];
const REQUIRED_TRIGGER_SQL = {
  tenant_registry_events_no_update:
    "CREATE TRIGGER tenant_registry_events_no_update BEFORE UPDATE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
  tenant_registry_events_no_delete:
    "CREATE TRIGGER tenant_registry_events_no_delete BEFORE DELETE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
  tenant_registry_events_no_replace:
    "CREATE TRIGGER tenant_registry_events_no_replace BEFORE INSERT ON tenant_registry_events WHEN EXISTS(SELECT 1 FROM tenant_registry_events WHERE event_id = NEW.event_id OR (aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id AND aggregate_revision = NEW.aggregate_revision)) BEGIN SELECT RAISE(ABORT, 'tenant registry event replacement is forbidden'); END",
  tenant_registry_events_sequence_guard:
    "CREATE TRIGGER tenant_registry_events_sequence_guard BEFORE INSERT ON tenant_registry_events WHEN NEW.aggregate_revision != COALESCE((SELECT MAX(aggregate_revision) + 1 FROM tenant_registry_events WHERE aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id), 1) BEGIN SELECT RAISE(ABORT, 'tenant registry event sequence is not contiguous'); END",
};
const REQUIRED_TABLES_SET = new Set(REQUIRED_TABLES);

function normalizeSchemaSql(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().replace(/;$/, "").toLowerCase();
}

export function inspectTenantRegistrySchemaObjects(objects) {
  const byName = new Map(objects.map(object => [object.name, object]));
  const missingTables = REQUIRED_TABLES.filter(name => byName.get(name)?.type !== "table");
  const missingTriggers = Object.keys(REQUIRED_TRIGGER_SQL).filter(name => byName.get(name)?.type !== "trigger");
  const invalidTriggers = Object.entries(REQUIRED_TRIGGER_SQL)
    .filter(([name, expected]) => byName.get(name)?.type === "trigger" &&
      normalizeSchemaSql(byName.get(name)?.sql) !== normalizeSchemaSql(expected))
    .map(([name]) => name);
  return { missingTables, missingTriggers, invalidTriggers };
}

export function evaluateTenantRegistryIntegrity({
  schemaObjects,
  schemaVersion,
  environment,
  expectedEnvironment,
}) {
  const ready = schemaVersion === SCHEMA_VERSION &&
    schemaObjects.missingTables.length === 0 &&
    schemaObjects.missingTriggers.length === 0 &&
    schemaObjects.invalidTriggers.length === 0 &&
    environment === expectedEnvironment;
  return { ready, environment, schemaVersion, ...schemaObjects };
}

export class TenantRegistry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    if (!ENVIRONMENTS.has(environment)) {
      throw new Error("TENANT_REGISTRY_ENVIRONMENT must be an explicit supported environment.");
    }

    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_registry_schema_migrations (" +
        "version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
      );
      let version = Number(sql.exec(
        "SELECT MAX(version) AS version FROM tenant_registry_schema_migrations",
      ).one().version ?? 0);
      if (!Number.isSafeInteger(version) || version < 0 || version > SCHEMA_VERSION) {
        throw new Error("TENANT_REGISTRY_SCHEMA_UNSUPPORTED");
      }

      if (version === 0) {
        sql.exec(
          "CREATE TABLE tenant_registry_metadata (" +
          "key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        );
        sql.exec(
          "CREATE TABLE tenant_registry_tenants (" +
          "tenant_id TEXT PRIMARY KEY, environment TEXT NOT NULL, " +
          "lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN " +
          "('pending','active','suspending','suspended','evidence_review','retiring','retired')), " +
          "tenant_revision INTEGER NOT NULL CHECK (tenant_revision > 0), " +
          "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, " +
          "last_change_id TEXT NOT NULL, provisioning_attestation_id TEXT, " +
          "provisioning_evidence_digest TEXT, policy_version TEXT NOT NULL, " +
          "namespace_binding_digest TEXT NOT NULL)",
        );
        sql.exec(
          "CREATE TABLE tenant_registry_events (" +
          "event_id TEXT PRIMARY KEY, aggregate_type TEXT NOT NULL, " +
          "aggregate_id TEXT NOT NULL, aggregate_revision INTEGER NOT NULL CHECK (aggregate_revision > 0), " +
          "tenant_id TEXT, environment TEXT NOT NULL, event_type TEXT NOT NULL, " +
          "from_state TEXT, to_state TEXT, catalog_revision INTEGER, tenant_revision INTEGER, " +
          "actor_or_service_identity TEXT NOT NULL, assertion_jti TEXT, reason_code TEXT NOT NULL, " +
          "request_digest TEXT NOT NULL, policy_version TEXT NOT NULL, created_at INTEGER NOT NULL, " +
          "UNIQUE(aggregate_type, aggregate_id, aggregate_revision))",
        );
        sql.exec(
          "CREATE TABLE tenant_registry_assertion_jtis (" +
          "jti TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL, " +
          "operation TEXT NOT NULL, key_id TEXT NOT NULL, issued_at INTEGER NOT NULL, " +
          "expires_at INTEGER NOT NULL, consumed_at INTEGER NOT NULL)",
        );
        sql.exec(
          "CREATE TRIGGER tenant_registry_events_no_update BEFORE UPDATE ON tenant_registry_events " +
          "BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
        );
        sql.exec(
          "CREATE TRIGGER tenant_registry_events_no_delete BEFORE DELETE ON tenant_registry_events " +
          "BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
        );
        sql.exec(
          "CREATE TRIGGER tenant_registry_events_no_replace BEFORE INSERT ON tenant_registry_events " +
          "WHEN EXISTS(SELECT 1 FROM tenant_registry_events WHERE event_id = NEW.event_id OR " +
          "(aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id AND " +
          "aggregate_revision = NEW.aggregate_revision)) " +
          "BEGIN SELECT RAISE(ABORT, 'tenant registry event replacement is forbidden'); END",
        );
        sql.exec(
          "CREATE TRIGGER tenant_registry_events_sequence_guard BEFORE INSERT ON tenant_registry_events " +
          "WHEN NEW.aggregate_revision != COALESCE((SELECT MAX(aggregate_revision) + 1 " +
          "FROM tenant_registry_events WHERE aggregate_type = NEW.aggregate_type AND " +
          "aggregate_id = NEW.aggregate_id), 1) " +
          "BEGIN SELECT RAISE(ABORT, 'tenant registry event sequence is not contiguous'); END",
        );
        sql.exec(
          "INSERT INTO tenant_registry_metadata(key, value) VALUES('environment', ?)",
          environment,
        );
        sql.exec(
          "INSERT INTO tenant_registry_schema_migrations(version, applied_at) VALUES(1, ?)",
          Date.now(),
        );
        version = 1;
      }

      if (version === 1) {
        sql.exec("ALTER TABLE tenant_registry_assertion_jtis ADD COLUMN tenant_id TEXT");
        sql.exec("ALTER TABLE tenant_registry_assertion_jtis ADD COLUMN change_id TEXT");
        sql.exec("ALTER TABLE tenant_registry_assertion_jtis ADD COLUMN request_digest TEXT");
        sql.exec("ALTER TABLE tenant_registry_assertion_jtis ADD COLUMN event_id TEXT");
        sql.exec("ALTER TABLE tenant_registry_assertion_jtis ADD COLUMN result_json TEXT");
        sql.exec(
          "CREATE TABLE tenant_registry_change_receipts (" +
          "change_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, request_digest TEXT NOT NULL, " +
          "event_id TEXT NOT NULL, result_json TEXT NOT NULL CHECK(json_valid(result_json)), " +
          "created_at INTEGER NOT NULL)",
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_registry_metadata(key, value) VALUES('catalog_revision', '0')",
        );
        sql.exec(
          "INSERT INTO tenant_registry_schema_migrations(version, applied_at) VALUES(2, ?)",
          Date.now(),
        );
        version = 2;
      }

      if (version !== SCHEMA_VERSION) throw new Error("TENANT_REGISTRY_SCHEMA_UNSUPPORTED");
      const integrity = this.inspectIntegritySync();
      if (!integrity.ready) throw new Error("TENANT_REGISTRY_SCHEMA_CORRUPT");
      const storedEnvironment = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
      ).toArray()[0]?.value;
      if (storedEnvironment !== environment) {
        throw new Error("TENANT_REGISTRY_ENVIRONMENT_MISMATCH");
      }
    });
  }

  inspectIntegritySync() {
    const sql = this.ctx.storage.sql;
    const objects = sql.exec(
      "SELECT type, name, sql FROM sqlite_master WHERE name GLOB 'tenant_registry_*' AND type IN ('table', 'trigger')",
    ).toArray();
    const schemaObjects = inspectTenantRegistrySchemaObjects(objects);

    // Do not query tables whose existence has not already been established.
    // Corruption is a not-ready state, not an exception or a partial health result.
    if (schemaObjects.missingTables.length > 0 ||
        schemaObjects.missingTriggers.length > 0 ||
        schemaObjects.invalidTriggers.length > 0) {
      return evaluateTenantRegistryIntegrity({
        schemaObjects,
        schemaVersion: null,
        environment: null,
        expectedEnvironment: this.env.TENANT_REGISTRY_ENVIRONMENT,
      });
    }

    const migration = sql.exec(
      "SELECT MAX(version) AS version FROM tenant_registry_schema_migrations",
    ).toArray()[0];
    const schemaVersion = Number(migration?.version ?? 0);
    const environment = sql.exec(
      "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
    ).toArray()[0]?.value ?? null;
    return evaluateTenantRegistryIntegrity({
      schemaObjects,
      schemaVersion,
      environment,
      expectedEnvironment: this.env.TENANT_REGISTRY_ENVIRONMENT,
    });
  }

  inspectIntegrity() {
    return this.inspectIntegritySync();
  }

  getHealth() {
    const integrity = this.inspectIntegritySync();
    if (!integrity.ready) {
      return {
        ready: false,
        environment: integrity.environment,
        schemaVersion: integrity.schemaVersion,
        tenantCount: null,
        dispatchEnabled: false,
      };
    }
    const tenantCount = Number(this.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_registry_tenants",
    ).one().count);
    return {
      ready: true,
      environment: integrity.environment,
      schemaVersion: integrity.schemaVersion,
      tenantCount,
      dispatchEnabled: false,
    };
  }
}
