import { DurableObject } from "cloudflare:workers";
import { verifyTenantRegistryAssertion } from "./identity/tenant-registry-assertion.js";
import { isValidRegistryTaskScope, sha256Canonical } from "./orchestrator-protocol.js";

const SCHEMA_VERSION = 6;
const ENVIRONMENTS = new Set(["staging", "production"]);
const ORCHESTRATOR_LEDGER_OBJECT_NAME = "platform-task-admission-global-v1";
const REQUIRED_TABLES = [
  "tenant_registry_schema_migrations",
  "tenant_registry_metadata",
  "tenant_registry_tenants",
  "tenant_registry_events",
  "tenant_registry_assertion_jtis",
  "tenant_registry_change_receipts",
  "tenant_registry_permit_admissions",
  "tenant_registry_operation_scope_locks",
  "tenant_registry_task_scope_seals",
];
const TASK_SCOPE_SEAL_TABLE_SQL =
  "CREATE TABLE tenant_registry_task_scope_seals (" +
  "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, " +
  "seal_state TEXT NOT NULL CHECK(seal_state IN ('UNBOUND_SEALED','REGISTRY_BOUND')), " +
  "operation_id TEXT, request_digest TEXT, created_at INTEGER NOT NULL CHECK(created_at>0), " +
  "CHECK((seal_state='UNBOUND_SEALED' AND operation_id IS NULL AND request_digest IS NULL) OR " +
  "(seal_state='REGISTRY_BOUND' AND operation_id IS NOT NULL AND length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*')), " +
  "PRIMARY KEY(tenant_id, project_id, task_id))";
const REQUIRED_TRIGGER_SQL = {
  tenant_registry_events_no_update:
    "CREATE TRIGGER tenant_registry_events_no_update BEFORE UPDATE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
  tenant_registry_events_no_delete:
    "CREATE TRIGGER tenant_registry_events_no_delete BEFORE DELETE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END",
  tenant_registry_events_no_replace:
    "CREATE TRIGGER tenant_registry_events_no_replace BEFORE INSERT ON tenant_registry_events WHEN EXISTS(SELECT 1 FROM tenant_registry_events WHERE event_id = NEW.event_id OR (aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id AND aggregate_revision = NEW.aggregate_revision)) BEGIN SELECT RAISE(ABORT, 'tenant registry event replacement is forbidden'); END",
  tenant_registry_events_sequence_guard:
    "CREATE TRIGGER tenant_registry_events_sequence_guard BEFORE INSERT ON tenant_registry_events WHEN NEW.aggregate_revision != COALESCE((SELECT MAX(aggregate_revision) + 1 FROM tenant_registry_events WHERE aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id), 1) BEGIN SELECT RAISE(ABORT, 'tenant registry event sequence is not contiguous'); END",
  tenant_registry_assertion_jtis_no_update:
    "CREATE TRIGGER tenant_registry_assertion_jtis_no_update BEFORE UPDATE ON tenant_registry_assertion_jtis BEGIN SELECT RAISE(ABORT, 'tenant registry assertion JTIs are append-only'); END",
  tenant_registry_assertion_jtis_no_delete:
    "CREATE TRIGGER tenant_registry_assertion_jtis_no_delete BEFORE DELETE ON tenant_registry_assertion_jtis BEGIN SELECT RAISE(ABORT, 'tenant registry assertion JTIs are append-only'); END",
  tenant_registry_assertion_jtis_no_replace:
    "CREATE TRIGGER tenant_registry_assertion_jtis_no_replace BEFORE INSERT ON tenant_registry_assertion_jtis WHEN EXISTS(SELECT 1 FROM tenant_registry_assertion_jtis WHERE jti = NEW.jti) BEGIN SELECT RAISE(ABORT, 'tenant registry assertion JTI replacement is forbidden'); END",
  tenant_registry_change_receipts_no_update:
    "CREATE TRIGGER tenant_registry_change_receipts_no_update BEFORE UPDATE ON tenant_registry_change_receipts BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
  tenant_registry_change_receipts_no_delete:
    "CREATE TRIGGER tenant_registry_change_receipts_no_delete BEFORE DELETE ON tenant_registry_change_receipts BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
  tenant_registry_change_receipts_no_replace:
    "CREATE TRIGGER tenant_registry_change_receipts_no_replace BEFORE INSERT ON tenant_registry_change_receipts WHEN EXISTS(SELECT 1 FROM tenant_registry_change_receipts WHERE change_id = NEW.change_id) BEGIN SELECT RAISE(ABORT, 'tenant registry change receipt replacement is forbidden'); END",
  tenant_registry_schema_migrations_no_update:
    "CREATE TRIGGER tenant_registry_schema_migrations_no_update BEFORE UPDATE ON tenant_registry_schema_migrations BEGIN SELECT RAISE(ABORT, 'tenant registry migrations are append-only'); END",
  tenant_registry_schema_migrations_no_delete:
    "CREATE TRIGGER tenant_registry_schema_migrations_no_delete BEFORE DELETE ON tenant_registry_schema_migrations BEGIN SELECT RAISE(ABORT, 'tenant registry migrations are append-only'); END",
  tenant_registry_schema_migrations_no_replace:
    "CREATE TRIGGER tenant_registry_schema_migrations_no_replace BEFORE INSERT ON tenant_registry_schema_migrations WHEN EXISTS(SELECT 1 FROM tenant_registry_schema_migrations WHERE version = NEW.version) BEGIN SELECT RAISE(ABORT, 'tenant registry migration replacement is forbidden'); END",
  tenant_registry_permit_admissions_no_update:
    "CREATE TRIGGER tenant_registry_permit_admissions_no_update BEFORE UPDATE ON tenant_registry_permit_admissions BEGIN SELECT RAISE(ABORT, 'tenant registry permit admissions are append-only'); END",
  tenant_registry_permit_admissions_no_delete:
    "CREATE TRIGGER tenant_registry_permit_admissions_no_delete BEFORE DELETE ON tenant_registry_permit_admissions BEGIN SELECT RAISE(ABORT, 'tenant registry permit admissions are append-only'); END",
  tenant_registry_permit_admissions_no_replace:
    "CREATE TRIGGER tenant_registry_permit_admissions_no_replace BEFORE INSERT ON tenant_registry_permit_admissions WHEN EXISTS(SELECT 1 FROM tenant_registry_permit_admissions WHERE (tenant_id = NEW.tenant_id AND operation_id = NEW.operation_id) OR permit_jti = NEW.permit_jti) BEGIN SELECT RAISE(ABORT, 'tenant registry permit admission replacement is forbidden'); END",
  tenant_registry_operation_scope_locks_no_update:
    "CREATE TRIGGER tenant_registry_operation_scope_locks_no_update BEFORE UPDATE ON tenant_registry_operation_scope_locks BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope locks are immutable'); END",
  tenant_registry_operation_scope_locks_no_replace:
    "CREATE TRIGGER tenant_registry_operation_scope_locks_no_replace BEFORE INSERT ON tenant_registry_operation_scope_locks WHEN EXISTS(SELECT 1 FROM tenant_registry_operation_scope_locks WHERE (tenant_id = NEW.tenant_id AND operation_type = NEW.operation_type AND scheduler_namespace = NEW.scheduler_namespace) OR (tenant_id = NEW.tenant_id AND operation_id = NEW.operation_id)) BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope lock replacement is forbidden'); END",
  tenant_registry_operation_scope_locks_admission_guard:
    "CREATE TRIGGER tenant_registry_operation_scope_locks_admission_guard BEFORE INSERT ON tenant_registry_operation_scope_locks WHEN NOT EXISTS(SELECT 1 FROM tenant_registry_permit_admissions WHERE tenant_id = NEW.tenant_id AND environment = NEW.environment AND operation_id = NEW.operation_id AND operation_type = NEW.operation_type AND scheduler_namespace = NEW.scheduler_namespace) BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope lock requires an admission root'); END",
  tenant_registry_operation_scope_locks_release_guard:
    "CREATE TRIGGER tenant_registry_operation_scope_locks_release_guard BEFORE DELETE ON tenant_registry_operation_scope_locks WHEN NOT EXISTS(SELECT 1 FROM tenant_registry_events e JOIN tenant_registry_change_receipts r ON r.event_id = e.event_id WHERE e.event_type = 'tenant.permit.admission.resolved' AND e.aggregate_type = 'permit_admission' AND e.aggregate_id = (OLD.tenant_id || ':' || OLD.operation_id) AND e.aggregate_revision = 2 AND e.tenant_id = OLD.tenant_id AND e.environment = OLD.environment AND e.to_state = 'COMPLETED' AND e.request_digest = (SELECT request_digest FROM tenant_registry_permit_admissions WHERE tenant_id = OLD.tenant_id AND operation_id = OLD.operation_id) AND r.change_id = ('pr-' || substr(OLD.operation_id, 4)) AND r.tenant_id = OLD.tenant_id AND length(r.request_digest) = 64 AND r.request_digest NOT GLOB '*[^0-9a-f]*') BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope lock requires an authoritative completion receipt'); END",
  tenant_registry_task_scope_seals_no_update:
    "CREATE TRIGGER tenant_registry_task_scope_seals_no_update BEFORE UPDATE ON tenant_registry_task_scope_seals BEGIN SELECT RAISE(ABORT, 'tenant registry task scope seals are immutable'); END",
  tenant_registry_task_scope_seals_no_delete:
    "CREATE TRIGGER tenant_registry_task_scope_seals_no_delete BEFORE DELETE ON tenant_registry_task_scope_seals BEGIN SELECT RAISE(ABORT, 'tenant registry task scope seals are immutable'); END",
  tenant_registry_task_scope_seals_no_replace:
    "CREATE TRIGGER tenant_registry_task_scope_seals_no_replace BEFORE INSERT ON tenant_registry_task_scope_seals WHEN EXISTS(SELECT 1 FROM tenant_registry_task_scope_seals WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT, 'tenant registry task scope seal replacement is forbidden'); END",
  tenant_registry_task_scope_seals_insert_guard:
    "CREATE TRIGGER tenant_registry_task_scope_seals_insert_guard BEFORE INSERT ON tenant_registry_task_scope_seals WHEN NEW.environment<>(SELECT value FROM tenant_registry_metadata WHERE key='environment') OR (NEW.seal_state='UNBOUND_SEALED' AND EXISTS(SELECT 1 FROM tenant_registry_permit_admissions WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND task_id=NEW.task_id)) OR (NEW.seal_state='REGISTRY_BOUND' AND (SELECT COUNT(*) FROM tenant_registry_permit_admissions WHERE tenant_id=NEW.tenant_id AND environment=NEW.environment AND project_id=NEW.project_id AND task_id=NEW.task_id AND operation_id=NEW.operation_id AND request_digest=NEW.request_digest)<>1) BEGIN SELECT RAISE(ABORT, 'tenant registry task scope seal does not match authoritative admission roots'); END",
  tenant_registry_permit_admissions_task_scope_seal_fence:
    "CREATE TRIGGER tenant_registry_permit_admissions_task_scope_seal_fence BEFORE INSERT ON tenant_registry_permit_admissions WHEN EXISTS(SELECT 1 FROM tenant_registry_task_scope_seals WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND task_id=NEW.task_id) BEGIN SELECT RAISE(ABORT, 'tenant registry task scope is already sealed'); END",
};

export const TENANT_REGISTRY_TASK_SCOPE_SEAL_SCHEMA_OBJECTS = Object.freeze([
  { type: "table", name: "tenant_registry_task_scope_seals", sql: TASK_SCOPE_SEAL_TABLE_SQL },
  ...Object.entries(REQUIRED_TRIGGER_SQL)
    .filter(([name]) => name.startsWith("tenant_registry_task_scope_seals_") ||
      name === "tenant_registry_permit_admissions_task_scope_seal_fence")
    .map(([name, sql]) => ({ type: "trigger", name, sql })),
]);

const REQUIRED_TABLES_SET = new Set(REQUIRED_TABLES);
const V4_SCOPE_INDEX_SQL =
  "CREATE UNIQUE INDEX tenant_registry_permit_admissions_by_scope " +
  "ON tenant_registry_permit_admissions(tenant_id, operation_type, scheduler_namespace)";

function normalizeSchemaSql(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().replace(/;$/, "").toLowerCase();
}

async function deriveOperationId(environment, tenantId, operationType, schedulerNamespace, scheduledWindow) {
  const identity = JSON.stringify({
    environment,
    tenantId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
  });
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(identity),
  ));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  digest.fill(0);
  return "op-" + hex;
}

function loadPermitAdmissionResolution(sql, root, scope) {
  const operationId = root?.operation_id;
  if (typeof operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(operationId)) {
    throw Object.assign(new Error("Tenant Registry permit operation identity is corrupt."), {
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });
  }
  const operationDigest = operationId.slice(3);
  const changeId = "pr-" + operationDigest;
  const eventId = "tr-resolved-" + operationDigest;
  const aggregateId = scope.tenantId + ":" + operationId;
  const receipt = sql.exec(
    "SELECT tenant_id, request_digest, event_id, result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
    changeId,
  ).toArray()[0] ?? null;
  const event = sql.exec(
    "SELECT event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
    "event_type, from_state, to_state, tenant_revision, actor_or_service_identity, assertion_jti, reason_code, request_digest " +
    "FROM tenant_registry_events WHERE event_id = ?",
    eventId,
  ).toArray()[0] ?? null;

  if (!receipt && !event) return null;

  let result;
  try {
    result = JSON.parse(receipt?.result_json ?? "");
  } catch {
    result = null;
  }
  const digest = receipt?.request_digest;
  if (!receipt || !event ||
      receipt.tenant_id !== scope.tenantId ||
      receipt.event_id !== eventId ||
      typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
      !result || typeof result !== "object" || Array.isArray(result) ||
      result.resolved !== true ||
      result.tenantId !== scope.tenantId ||
      result.environment !== scope.environment ||
      result.operationId !== operationId ||
      result.operationType !== scope.operationType ||
      result.schedulerNamespace !== scope.schedulerNamespace ||
      result.scheduledWindow !== root.scheduled_window ||
      result.taskId !== root.task_id ||
      result.projectId !== root.project_id ||
      result.terminalState !== "COMPLETED" ||
      result.receiptDigest !== digest ||
      result.resolutionEventId !== eventId ||
      !Number.isSafeInteger(result.resolvedAt) || result.resolvedAt < 1 ||
      event.event_id !== eventId ||
      event.aggregate_type !== "permit_admission" ||
      event.aggregate_id !== aggregateId ||
      Number(event.aggregate_revision) !== 2 ||
      event.tenant_id !== scope.tenantId ||
      event.environment !== scope.environment ||
      event.event_type !== "tenant.permit.admission.resolved" ||
      event.from_state !== "RESERVED" ||
      event.to_state !== "COMPLETED" ||
      Number(event.tenant_revision) !== Number(root.tenant_revision) ||
      event.actor_or_service_identity !== "orchestrator-ledger" ||
      event.reason_code !== "ledger_task_completed" ||
      event.request_digest !== root.request_digest ||
      event.assertion_jti !== (result.admissionJti ?? null) ||
      (result.admissionJti !== undefined &&
        (typeof result.admissionJti !== "string" || result.admissionJti.length < 1)) ||
      receipt.result_json !== JSON.stringify(result)) {
    throw Object.assign(new Error("Tenant Registry permit resolution receipt or event is inconsistent."), {
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });
  }
  return result;
}

function loadPermitAdmissionScopeLockOwner(sql, lock, scope) {
  if (!lock) return null;
  if (lock.environment !== scope.environment ||
      typeof lock.operation_id !== "string" ||
      !/^op-[a-f0-9]{64}$/.test(lock.operation_id)) {
    throw Object.assign(new Error("Tenant Registry operation scope lock identity is corrupt."), {
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });
  }
  const ownerRoot = sql.exec(
    "SELECT * FROM tenant_registry_permit_admissions WHERE tenant_id = ? AND operation_id = ?",
    scope.tenantId,
    lock.operation_id,
  ).toArray()[0] ?? null;
  if (!ownerRoot ||
      ownerRoot.environment !== scope.environment ||
      ownerRoot.operation_type !== scope.operationType ||
      ownerRoot.scheduler_namespace !== scope.schedulerNamespace) {
    throw Object.assign(new Error("Tenant Registry operation scope lock has no matching admission root."), {
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });
  }
  if (loadPermitAdmissionResolution(sql, ownerRoot, scope)) {
    throw Object.assign(new Error("Tenant Registry resolved operation still owns an active scope lock."), {
      code: "TENANT_REGISTRY_STATE_CORRUPT",
    });
  }
  return ownerRoot;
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
        for (const [triggerName, triggerSql] of Object.entries(REQUIRED_TRIGGER_SQL)) {
          if (triggerName.startsWith("tenant_registry_assertion_jtis_") ||
              triggerName.startsWith("tenant_registry_change_receipts_") ||
              triggerName.startsWith("tenant_registry_schema_migrations_")) {
            sql.exec(triggerSql);
          }
        }
      }

      if (version === 2) {
        sql.exec(
          "CREATE TABLE tenant_registry_permit_admissions (" +
          "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_id TEXT NOT NULL, " +
          "attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8), " +
          "permit_jti TEXT NOT NULL UNIQUE, request_digest TEXT NOT NULL, " +
          "tenant_revision INTEGER NOT NULL CHECK(tenant_revision > 0), " +
          "pause_epoch INTEGER NOT NULL CHECK(pause_epoch >= 0), policy_version TEXT NOT NULL, " +
          "permit_key_policy_revision INTEGER NOT NULL CHECK(permit_key_policy_revision > 0), " +
          "event_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, " +
          "PRIMARY KEY(tenant_id, operation_id))",
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_registry_metadata(key, value) VALUES('pause_epoch', '0')",
        );
        sql.exec(
          "INSERT OR IGNORE INTO tenant_registry_metadata(key, value) VALUES('permit_key_policy_revision', '1')",
        );
        for (const name of [
          "tenant_registry_permit_admissions_no_update",
          "tenant_registry_permit_admissions_no_delete",
          "tenant_registry_permit_admissions_no_replace",
        ]) {
          sql.exec(REQUIRED_TRIGGER_SQL[name]);
        }
        sql.exec(
          "INSERT INTO tenant_registry_schema_migrations(version, applied_at) VALUES(3, ?)",
          Date.now(),
        );
        version = 3;
      }

      // Migration v4 is intentionally preserved as the original immutable
      // schema contract: operation scope uniqueness is held by its index.
      if (version === 3) {
        const legacyAdmissionCount = Number(sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_registry_permit_admissions",
        ).one().count);
        if (legacyAdmissionCount !== 0) {
          throw new Error("TENANT_REGISTRY_SCHEMA_MIGRATION_REQUIRES_OPERATOR_RECONCILIATION");
        }
        sql.exec(
          "ALTER TABLE tenant_registry_tenants ADD COLUMN pause_epoch INTEGER NOT NULL DEFAULT 0",
        );
        sql.exec(
          "ALTER TABLE tenant_registry_permit_admissions ADD COLUMN operation_type TEXT NOT NULL DEFAULT 'legacy_unknown'",
        );
        sql.exec(
          "ALTER TABLE tenant_registry_permit_admissions ADD COLUMN scheduler_namespace TEXT NOT NULL DEFAULT 'legacy_unknown'",
        );
        sql.exec(
          "ALTER TABLE tenant_registry_permit_admissions ADD COLUMN scheduled_window TEXT NOT NULL DEFAULT 'legacy_unknown'",
        );
        sql.exec(V4_SCOPE_INDEX_SQL);
        sql.exec(
          "INSERT INTO tenant_registry_schema_migrations(version, applied_at) VALUES(4, ?)",
          Date.now(),
        );
        version = 4;
      }

      // Migration v5 moves active scope ownership into its own table without
      // rewriting v4 history. Existing v4 admissions are conservatively
      // backfilled as locked; their missing task identity remains legacy_unknown
      // and therefore cannot be released by a fabricated terminal receipt.
      if (version === 4) {
        const admissionColumns = new Set(sql.exec(
          "PRAGMA table_info(tenant_registry_permit_admissions)",
        ).toArray().map(column => column.name));
        for (const column of ["operation_type", "scheduler_namespace", "scheduled_window"]) {
          if (!admissionColumns.has(column)) {
            throw new Error("TENANT_REGISTRY_SCHEMA_V4_ADMISSION_SCOPE_INCOMPLETE");
          }
        }
        if (!admissionColumns.has("task_id")) {
          sql.exec(
            "ALTER TABLE tenant_registry_permit_admissions ADD COLUMN task_id TEXT NOT NULL DEFAULT 'legacy_unknown'",
          );
        }
        if (!admissionColumns.has("project_id")) {
          sql.exec(
            "ALTER TABLE tenant_registry_permit_admissions ADD COLUMN project_id TEXT NOT NULL DEFAULT 'legacy_unknown'",
          );
        }
        const incompleteLegacyIdentity = Number(sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_registry_permit_admissions " +
          "WHERE task_id IS NULL OR task_id = '' OR project_id IS NULL OR project_id = ''",
        ).one().count);
        if (incompleteLegacyIdentity !== 0) {
          throw new Error("TENANT_REGISTRY_SCHEMA_V4_ADMISSION_IDENTITY_INVALID");
        }

        // Reinstall the corrected v5 predicate without changing the historical
        // v4 migration record or silently accepting the earlier OR-precedence bug.
        sql.exec("DROP TRIGGER IF EXISTS tenant_registry_permit_admissions_no_replace");
        sql.exec(REQUIRED_TRIGGER_SQL.tenant_registry_permit_admissions_no_replace);

        sql.exec(
          "CREATE TABLE tenant_registry_operation_scope_locks (" +
          "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_type TEXT NOT NULL, " +
          "scheduler_namespace TEXT NOT NULL, operation_id TEXT NOT NULL, created_at INTEGER NOT NULL, " +
          "PRIMARY KEY(tenant_id, operation_type, scheduler_namespace), UNIQUE(tenant_id, operation_id))",
        );
        for (const name of [
          "tenant_registry_operation_scope_locks_no_update",
          "tenant_registry_operation_scope_locks_no_replace",
          "tenant_registry_operation_scope_locks_admission_guard",
          "tenant_registry_operation_scope_locks_release_guard",
        ]) {
          sql.exec(REQUIRED_TRIGGER_SQL[name]);
        }

        // Backfill every historical admission as unresolved. The unique lock
        // constraints intentionally abort the whole migration on duplicate or
        // ambiguous scope ownership instead of selecting a winner.
        sql.exec(
          "INSERT INTO tenant_registry_operation_scope_locks(" +
          "tenant_id, environment, operation_type, scheduler_namespace, operation_id, created_at) " +
          "SELECT tenant_id, environment, operation_type, scheduler_namespace, operation_id, created_at " +
          "FROM tenant_registry_permit_admissions ORDER BY created_at, operation_id",
        );
        sql.exec("DROP INDEX IF EXISTS tenant_registry_permit_admissions_by_scope");
        sql.exec(
          "INSERT INTO tenant_registry_schema_migrations(version, applied_at) VALUES(5, ?)",
          Date.now(),
        );
        version = 5;
      }

      // Migration v6 adds an immutable Task-level admission fence. A seal and
      // a permit root serialize in the same Durable Object transaction domain:
      // whichever commits first determines whether the Task is bound or sealed-unbound.
      if (version === 5) {
        sql.exec(TASK_SCOPE_SEAL_TABLE_SQL);
        for (const name of [
          "tenant_registry_task_scope_seals_no_update",
          "tenant_registry_task_scope_seals_no_delete",
          "tenant_registry_task_scope_seals_no_replace",
          "tenant_registry_task_scope_seals_insert_guard",
          "tenant_registry_permit_admissions_task_scope_seal_fence",
        ]) {
          sql.exec(REQUIRED_TRIGGER_SQL[name]);
        }
        sql.exec(
          "INSERT INTO tenant_registry_schema_migrations(version, applied_at) VALUES(6, ?)",
          Date.now(),
        );
        version = 6;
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
  async sealTaskScope(input = {}) {
    const allowedKeys = new Set(["tenantId", "projectId", "taskId"]);
    const actualKeys = Object.keys(input ?? {});
    const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    const { tenantId, projectId, taskId } = input ?? {};
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const nowMs = Date.now();
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        actualKeys.length !== allowedKeys.size ||
        actualKeys.some(key => !allowedKeys.has(key)) ||
        typeof tenantId !== "string" || !identifier.test(tenantId) ||
        typeof projectId !== "string" || !identifier.test(projectId) ||
        typeof taskId !== "string" || !identifier.test(taskId) ||
        !ENVIRONMENTS.has(environment) || !Number.isSafeInteger(nowMs) || nowMs < 1) {
      throw Object.assign(new Error("Tenant Registry Task-scope seal request rejected."), {
        code: "TENANT_REGISTRY_TASK_SCOPE_SEAL_REJECTED",
      });
    }

    const sql = this.ctx.storage.sql;
    let result;
    this.ctx.storage.transactionSync(() => {
      const integrity = this.inspectIntegritySync();
      if (!integrity.ready) {
        throw Object.assign(new Error("Tenant Registry schema is not ready."), {
          code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
        });
      }
      const storedEnvironment = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key='environment'",
      ).toArray()[0]?.value;
      if (storedEnvironment !== environment) {
        throw Object.assign(new Error("Tenant Registry environment mismatch."), {
          code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
        });
      }
      const tenant = sql.exec(
        "SELECT lifecycle_state FROM tenant_registry_tenants WHERE tenant_id=? AND environment=?",
        tenantId, environment,
      ).toArray()[0] ?? null;
      if (!tenant || tenant.lifecycle_state !== "active") {
        throw Object.assign(new Error("Tenant Registry Task scope cannot be sealed for an inactive or unknown tenant."), {
          code: "TENANT_REGISTRY_PERMIT_ADMISSION_CLOSED",
        });
      }

      const roots = sql.exec(
        "SELECT operation_id, request_digest FROM tenant_registry_permit_admissions " +
        "WHERE tenant_id=? AND project_id=? AND task_id=? ORDER BY created_at, operation_id",
        tenantId, projectId, taskId,
      ).toArray();
      if (roots.length > 1) {
        throw Object.assign(new Error("Tenant Registry Task scope has multiple admission roots."), {
          code: "TENANT_REGISTRY_TASK_SCOPE_AMBIGUOUS",
        });
      }
      const root = roots[0] ?? null;
      const existing = sql.exec(
        "SELECT * FROM tenant_registry_task_scope_seals WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, projectId, taskId,
      ).toArray()[0] ?? null;
      const expectedState = root ? "REGISTRY_BOUND" : "UNBOUND_SEALED";
      const expectedOperationId = root?.operation_id ?? null;
      const expectedDigest = root?.request_digest ?? null;

      if (existing) {
        if (existing.environment !== environment ||
            existing.seal_state !== expectedState ||
            existing.operation_id !== expectedOperationId ||
            existing.request_digest !== expectedDigest ||
            !Number.isSafeInteger(Number(existing.created_at)) ||
            Number(existing.created_at) < 1) {
          throw Object.assign(new Error("Tenant Registry Task-scope seal conflicts with authoritative roots."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        result = {
          found: true, valid: true, tenantId, environment, projectId, taskId,
          state: existing.seal_state, operationId: existing.operation_id,
          requestDigest: existing.request_digest, createdAt: Number(existing.created_at),
          replayed: true,
        };
        return;
      }

      if (root) {
        const scope = {
          tenantId, environment,
          operationType: sql.exec(
            "SELECT operation_type FROM tenant_registry_permit_admissions WHERE tenant_id=? AND operation_id=?",
            tenantId, root.operation_id,
          ).toArray()[0]?.operation_type,
          schedulerNamespace: sql.exec(
            "SELECT scheduler_namespace FROM tenant_registry_permit_admissions WHERE tenant_id=? AND operation_id=?",
            tenantId, root.operation_id,
          ).toArray()[0]?.scheduler_namespace,
        };
        const lock = sql.exec(
          "SELECT operation_id, environment FROM tenant_registry_operation_scope_locks " +
          "WHERE tenant_id=? AND operation_type=? AND scheduler_namespace=?",
          tenantId, scope.operationType, scope.schedulerNamespace,
        ).toArray()[0] ?? null;
        const resolution = loadPermitAdmissionResolution(sql, root, scope);
        const ownsExactLock = lock?.operation_id === root.operation_id &&
          lock.environment === environment;
        if ((resolution && ownsExactLock) || (!resolution && !ownsExactLock)) {
          throw Object.assign(new Error("Tenant Registry Task-scope root has neither an exact active Scope Lock nor a verified terminal resolution."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
      }

      sql.exec(
        "INSERT INTO tenant_registry_task_scope_seals(" +
        "tenant_id, environment, project_id, task_id, seal_state, operation_id, request_digest, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        tenantId, environment, projectId, taskId, expectedState,
        expectedOperationId, expectedDigest, nowMs,
      );
      const persisted = sql.exec(
        "SELECT * FROM tenant_registry_task_scope_seals WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, projectId, taskId,
      ).toArray()[0] ?? null;
      if (!persisted || persisted.environment !== environment ||
          persisted.seal_state !== expectedState ||
          persisted.operation_id !== expectedOperationId ||
          persisted.request_digest !== expectedDigest ||
          Number(persisted.created_at) !== nowMs) {
        throw Object.assign(new Error("Tenant Registry Task-scope seal persistence verification failed."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      result = {
        found: true, valid: true, tenantId, environment, projectId, taskId,
        state: expectedState, operationId: expectedOperationId,
        requestDigest: expectedDigest, createdAt: nowMs, replayed: false,
      };
    });
    return result;
  }

  async registerTenant({
    tenantId,
    changeId,
    policyVersion,
    namespaceBindingDigest,
    assertion,
  }) {
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const nowMs = Date.now();
    if (typeof tenantId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tenantId) ||
        typeof changeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(changeId) ||
        typeof policyVersion !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(policyVersion) ||
        typeof namespaceBindingDigest !== "string" || !/^[a-f0-9]{64}$/.test(namespaceBindingDigest) ||
        !Number.isSafeInteger(nowMs) || nowMs < 1 ||
        typeof assertion !== "string" || assertion.length > 4096) {
      throw Object.assign(new Error("Tenant Registry registration rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }

    const target = {
      changeId,
      lifecycleState: "pending",
      policyVersion,
      namespaceBindingDigest,
    };
    const assertionKeys = this.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS;
    const assertionKeyPolicy = this.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY;
    if (typeof assertionKeys !== "string" || assertionKeys.length > 4096 ||
        typeof assertionKeyPolicy !== "string" || assertionKeyPolicy.length > 4096) {
      throw Object.assign(new Error("Tenant Registry assertion key policy is unavailable."), {
        code: "TENANT_REGISTRY_ASSERTION_REJECTED",
      });
    }
    const verified = await verifyTenantRegistryAssertion(
      assertionKeys,
      assertion,
      {
        subject: "tenant-registry-provisioner",
        operation: "registerTenant",
        environment,
        tenantId,
        target,
        nowMs,
      },
      assertionKeyPolicy,
    );

    const sql = this.ctx.storage.sql;
    let result;
    this.ctx.storage.transactionSync(() => {
      const integrity = this.inspectIntegritySync();
      if (!integrity.ready) {
        throw Object.assign(new Error("Tenant Registry schema is not ready."), {
          code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
        });
      }
      const storedEnvironment = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
      ).toArray()[0]?.value;
      if (storedEnvironment !== environment) {
        throw Object.assign(new Error("Tenant Registry environment mismatch."), {
          code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
        });
      }

      const existingJti = sql.exec(
        "SELECT tenant_id, change_id, request_digest, event_id, result_json " +
        "FROM tenant_registry_assertion_jtis WHERE jti = ?",
        verified.jti,
      ).toArray()[0];
      if (existingJti) {
        if (existingJti.tenant_id !== tenantId || existingJti.change_id !== changeId ||
            existingJti.request_digest !== verified.targetDigest || !existingJti.event_id ||
            !existingJti.result_json) {
          throw Object.assign(new Error("Tenant Registry assertion JTI replay conflict."), {
            code: "TENANT_REGISTRY_JTI_REPLAY_CONFLICT",
          });
        }
        const event = sql.exec(
          "SELECT event_id FROM tenant_registry_events WHERE event_id = ? AND tenant_id = ?",
          existingJti.event_id,
          tenantId,
        ).toArray()[0];
        const tenant = sql.exec(
          "SELECT tenant_id FROM tenant_registry_tenants WHERE tenant_id = ? AND environment = ?",
          tenantId,
          environment,
        ).toArray()[0];
        if (!event || !tenant) {
          throw Object.assign(new Error("Tenant Registry replay receipt is incomplete."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        result = { ...JSON.parse(existingJti.result_json), replayed: true };
        return;
      }

      const priorChange = sql.exec(
        "SELECT tenant_id, request_digest, event_id, result_json " +
        "FROM tenant_registry_change_receipts WHERE change_id = ?",
        changeId,
      ).toArray()[0];
      if (priorChange) {
        if (priorChange.tenant_id !== tenantId ||
            priorChange.request_digest !== verified.targetDigest) {
          throw Object.assign(new Error("Tenant Registry change ID was reused with different content."), {
            code: "TENANT_REGISTRY_CHANGE_CONFLICT",
          });
        }
        const event = sql.exec(
          "SELECT event_id FROM tenant_registry_events WHERE event_id = ? AND tenant_id = ?",
          priorChange.event_id,
          tenantId,
        ).toArray()[0];
        const tenant = sql.exec(
          "SELECT tenant_id FROM tenant_registry_tenants WHERE tenant_id = ? AND environment = ?",
          tenantId,
          environment,
        ).toArray()[0];
        if (!event || !tenant || !priorChange.result_json) {
          throw Object.assign(new Error("Tenant Registry change receipt is incomplete."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        sql.exec(
          "INSERT INTO tenant_registry_assertion_jtis(" +
          "jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
          "tenant_id, change_id, request_digest, event_id, result_json) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          verified.jti,
          "tenant-registry-control-plane",
          verified.subject,
          verified.operation,
          verified.kid,
          verified.issuedAt,
          verified.expiresAt,
          nowMs,
          tenantId,
          changeId,
          verified.targetDigest,
          priorChange.event_id,
          priorChange.result_json,
        );
        result = { ...JSON.parse(priorChange.result_json), replayed: true };
        return;
      }

      const existingTenant = sql.exec(
        "SELECT tenant_id FROM tenant_registry_tenants WHERE tenant_id = ?",
        tenantId,
      ).toArray()[0];
      if (existingTenant) {
        throw Object.assign(new Error("Tenant Registry tenant already exists."), {
          code: "TENANT_REGISTRY_TENANT_EXISTS",
        });
      }

      const tenantCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_tenants WHERE environment = ?",
        environment,
      ).one().count);
      if (!Number.isSafeInteger(tenantCount) || tenantCount < 0 || tenantCount >= 500) {
        throw Object.assign(new Error("Tenant Registry catalog capacity is exhausted or corrupt."), {
          code: "TENANT_REGISTRY_CATALOG_CAPACITY",
        });
      }

      const catalogRevisionText = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'catalog_revision'",
      ).toArray()[0]?.value;
      const catalogRevision = Number(catalogRevisionText);
      if (!Number.isSafeInteger(catalogRevision) || catalogRevision < 0) {
        throw Object.assign(new Error("Tenant Registry catalog revision is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      const nextCatalogRevision = catalogRevision + 1;
      const eventId = "tr-event-" + verified.jti;
      const baseResult = {
        tenantId,
        environment,
        lifecycleState: "pending",
        tenantRevision: 1,
        catalogRevision: nextCatalogRevision,
        eventId,
      };
      const resultJson = JSON.stringify(baseResult);

      sql.exec(
        "INSERT INTO tenant_registry_assertion_jtis(" +
        "jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
        "tenant_id, change_id, request_digest, event_id, result_json) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verified.jti,
        "tenant-registry-control-plane",
        verified.subject,
        verified.operation,
        verified.kid,
        verified.issuedAt,
        verified.expiresAt,
        nowMs,
        tenantId,
        changeId,
        verified.targetDigest,
        eventId,
        resultJson,
      );
      sql.exec(
        "INSERT INTO tenant_registry_tenants(" +
        "tenant_id, environment, lifecycle_state, tenant_revision, created_at, updated_at, " +
        "last_change_id, provisioning_attestation_id, provisioning_evidence_digest, " +
        "policy_version, namespace_binding_digest) " +
        "VALUES(?, ?, 'pending', 1, ?, ?, ?, NULL, NULL, ?, ?)",
        tenantId,
        environment,
        nowMs,
        nowMs,
        changeId,
        policyVersion,
        namespaceBindingDigest,
      );
      sql.exec(
        "INSERT INTO tenant_registry_events(" +
        "event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
        "event_type, from_state, to_state, catalog_revision, tenant_revision, " +
        "actor_or_service_identity, assertion_jti, reason_code, request_digest, policy_version, created_at) " +
        "VALUES(?, 'tenant', ?, 1, ?, ?, 'tenant.registered', NULL, 'pending', ?, 1, ?, ?, " +
        "'tenant_registered', ?, ?, ?)",
        eventId,
        tenantId,
        tenantId,
        environment,
        nextCatalogRevision,
        verified.subject,
        verified.jti,
        verified.targetDigest,
        policyVersion,
        nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_registry_change_receipts(" +
        "change_id, tenant_id, request_digest, event_id, result_json, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?)",
        changeId,
        tenantId,
        verified.targetDigest,
        eventId,
        resultJson,
        nowMs,
      );
      sql.exec(
        "UPDATE tenant_registry_metadata SET value = ? WHERE key = 'catalog_revision'",
        String(nextCatalogRevision),
      );
      result = { ...baseResult, replayed: false };
    });
    return result;
  }


  async transitionTenant({
    tenantId,
    expectedTenantRevision,
    changeId,
    targetState,
    reasonCode,
    assertion,
  }) {
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const nowMs = Date.now();
    const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    // Only the admission fence is implemented in this slice.
    // Finalization and retirement stay closed until durable drain/retirement
    // evidence and their authoritative reconciliation paths exist.
    const allowedTransitions = {
      active: new Set(["suspending"]),
    };

    if (typeof tenantId !== "string" || !identifier.test(tenantId) ||
        typeof changeId !== "string" || !identifier.test(changeId) ||
        !Number.isSafeInteger(expectedTenantRevision) || expectedTenantRevision < 0 ||
        !["suspending", "suspended", "retiring", "retired"].includes(targetState) ||
        typeof reasonCode !== "string" || !/^[a-z][a-z0-9_]{2,63}$/.test(reasonCode) ||
        typeof assertion !== "string" || assertion.length > 4096 ||
        !Number.isSafeInteger(nowMs) || nowMs < 1) {
      throw Object.assign(new Error("Tenant Registry lifecycle request rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }

    const target = { changeId, expectedTenantRevision, targetState, reasonCode };
    const keys = this.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS;
    const keyPolicy = this.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY;
    if (typeof keys !== "string" || keys.length > 4096 ||
        typeof keyPolicy !== "string" || keyPolicy.length > 4096) {
      throw Object.assign(new Error("Tenant Registry assertion policy is unavailable."), {
        code: "TENANT_REGISTRY_ASSERTION_REJECTED",
      });
    }
    const verified = await verifyTenantRegistryAssertion(keys, assertion, {
      subject: "tenant-registry-provisioner",
      operation: "transitionTenant",
      environment,
      tenantId,
      target,
      nowMs,
    }, keyPolicy);

    const sql = this.ctx.storage.sql;
    const consumeJti = (eventId, resultJson) => sql.exec(
      "INSERT INTO tenant_registry_assertion_jtis(" +
      "jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
      "tenant_id, change_id, request_digest, event_id, result_json) " +
      "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      verified.jti, "tenant-registry-control-plane", verified.subject,
      verified.operation, verified.kid, verified.issuedAt, verified.expiresAt,
      nowMs, tenantId, changeId, verified.targetDigest, eventId, resultJson,
    );
    let result;
    this.ctx.storage.transactionSync(() => {
      if (!this.inspectIntegritySync().ready) {
        throw Object.assign(new Error("Tenant Registry integrity check failed."), {
          code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
        });
      }
      const storedEnvironment = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
      ).toArray()[0]?.value;
      if (storedEnvironment !== environment) {
        throw Object.assign(new Error("Tenant Registry environment mismatch."), {
          code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
        });
      }

      const existingJti = sql.exec(
        "SELECT tenant_id, change_id, request_digest, event_id, result_json " +
        "FROM tenant_registry_assertion_jtis WHERE jti = ?",
        verified.jti,
      ).toArray()[0];
      if (existingJti) {
        if (existingJti.tenant_id !== tenantId || existingJti.change_id !== changeId ||
            existingJti.request_digest !== verified.targetDigest ||
            !existingJti.event_id || !existingJti.result_json) {
          throw Object.assign(new Error("Tenant Registry assertion JTI replay conflict."), {
            code: "TENANT_REGISTRY_JTI_REPLAY_CONFLICT",
          });
        }
        const receipt = sql.exec(
          "SELECT tenant_id, request_digest, event_id, result_json " +
          "FROM tenant_registry_change_receipts WHERE change_id = ?",
          changeId,
        ).toArray()[0];
        const event = sql.exec(
          "SELECT event_id, tenant_id, environment, aggregate_revision, tenant_revision, " +
          "catalog_revision, to_state FROM tenant_registry_events WHERE event_id = ? AND tenant_id = ?",
          existingJti.event_id, tenantId,
        ).toArray()[0];
        let storedResult;
        try {
          storedResult = JSON.parse(existingJti.result_json);
        } catch {
          throw Object.assign(new Error("Tenant Registry replay result is corrupt."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        if (!receipt || receipt.tenant_id !== tenantId ||
            receipt.request_digest !== verified.targetDigest ||
            receipt.event_id !== existingJti.event_id ||
            receipt.result_json !== existingJti.result_json ||
            !event || event.environment !== environment ||
            Number(event.aggregate_revision) !== storedResult.tenantRevision ||
            Number(event.tenant_revision) !== storedResult.tenantRevision ||
            Number(event.catalog_revision) !== storedResult.catalogRevision ||
            event.to_state !== storedResult.lifecycleState) {
          throw Object.assign(new Error("Tenant Registry replay receipt is incomplete or inconsistent."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        result = { ...storedResult, replayed: true };
        return;
      }

      const priorChange = sql.exec(
        "SELECT tenant_id, request_digest, event_id, result_json " +
        "FROM tenant_registry_change_receipts WHERE change_id = ?",
        changeId,
      ).toArray()[0];
      if (priorChange) {
        if (priorChange.tenant_id !== tenantId ||
            priorChange.request_digest !== verified.targetDigest ||
            !priorChange.event_id || !priorChange.result_json) {
          throw Object.assign(new Error("Tenant Registry change ID conflict or incomplete receipt."), {
            code: "TENANT_REGISTRY_CHANGE_CONFLICT",
          });
        }
        const event = sql.exec(
          "SELECT event_id, tenant_id, environment, aggregate_revision, tenant_revision, " +
          "catalog_revision, to_state FROM tenant_registry_events WHERE event_id = ? AND tenant_id = ?",
          priorChange.event_id, tenantId,
        ).toArray()[0];
        let replayResult;
        try {
          replayResult = JSON.parse(priorChange.result_json);
        } catch {
          throw Object.assign(new Error("Tenant Registry change receipt result is corrupt."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        if (!event || event.environment !== environment ||
            replayResult.tenantId !== tenantId || replayResult.environment !== environment ||
            Number(event.aggregate_revision) !== replayResult.tenantRevision ||
            Number(event.tenant_revision) !== replayResult.tenantRevision ||
            Number(event.catalog_revision) !== replayResult.catalogRevision ||
            event.to_state !== replayResult.lifecycleState) {
          throw Object.assign(new Error("Tenant Registry change receipt and audit event are inconsistent."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        const replayJson = priorChange.result_json;
        sql.exec(
          "INSERT INTO tenant_registry_assertion_jtis(" +
          "jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
          "tenant_id, change_id, request_digest, event_id, result_json) " +
          "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          verified.jti, "tenant-registry-control-plane", verified.subject,
          verified.operation, verified.kid, verified.issuedAt, verified.expiresAt,
          nowMs, tenantId, changeId, verified.targetDigest, priorChange.event_id, replayJson,
        );
        result = { ...replayResult, replayed: true };
        return;
      }

      const tenant = sql.exec(
        "SELECT lifecycle_state, tenant_revision, policy_version " +
        "FROM tenant_registry_tenants WHERE tenant_id = ? AND environment = ?",
        tenantId, environment,
      ).toArray()[0];
      if (!tenant) {
        throw Object.assign(new Error("Tenant Registry tenant was not found."), {
          code: "TENANT_REGISTRY_TENANT_NOT_FOUND",
        });
      }
      const currentRevision = Number(tenant.tenant_revision);
      if (!Number.isSafeInteger(currentRevision) || currentRevision < 1) {
        throw Object.assign(new Error("Tenant Registry tenant revision is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      if (currentRevision !== expectedTenantRevision) {
        throw Object.assign(new Error("Tenant Registry tenant revision conflict."), {
          code: "TENANT_REGISTRY_REVISION_CONFLICT",
        });
      }
      if ((tenant.lifecycle_state === "suspending" && targetState === "suspended") ||
          targetState === "retiring" || targetState === "retired") {
        throw Object.assign(new Error("Tenant Registry lifecycle finalization is gated on authoritative evidence."), {
          code: "TENANT_REGISTRY_TRANSITION_GATE_CLOSED",
        });
      }
      if (!allowedTransitions[tenant.lifecycle_state]?.has(targetState)) {
        throw Object.assign(new Error("Tenant Registry lifecycle transition is not permitted."), {
          code: "TENANT_REGISTRY_TRANSITION_REJECTED",
        });
      }

      const catalogRevision = Number(sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'catalog_revision'",
      ).toArray()[0]?.value);
      if (!Number.isSafeInteger(catalogRevision) || catalogRevision < 0 ||
          catalogRevision >= Number.MAX_SAFE_INTEGER ||
          currentRevision >= Number.MAX_SAFE_INTEGER) {
        throw Object.assign(new Error("Tenant Registry revision is corrupt or exhausted."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }

      const nextTenantRevision = currentRevision + 1;
      const nextCatalogRevision = catalogRevision + 1;
      const eventId = "tr-event-" + verified.jti;
      const baseResult = {
        tenantId,
        environment,
        lifecycleState: targetState,
        tenantRevision: nextTenantRevision,
        catalogRevision: nextCatalogRevision,
        eventId,
      };
      const resultJson = JSON.stringify(baseResult);

      sql.exec(
        "INSERT INTO tenant_registry_assertion_jtis(" +
        "jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
        "tenant_id, change_id, request_digest, event_id, result_json) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verified.jti, "tenant-registry-control-plane", verified.subject,
        verified.operation, verified.kid, verified.issuedAt, verified.expiresAt,
        nowMs, tenantId, changeId, verified.targetDigest, eventId, resultJson,
      );

      const update = sql.exec(
        "UPDATE tenant_registry_tenants SET lifecycle_state = ?, tenant_revision = ?, " +
        "updated_at = ?, last_change_id = ? WHERE tenant_id = ? AND environment = ? " +
        "AND tenant_revision = ? AND lifecycle_state = ?",
        targetState, nextTenantRevision, nowMs, changeId, tenantId, environment,
        expectedTenantRevision, tenant.lifecycle_state,
      );
      const updatedTenant = sql.exec(
        "SELECT lifecycle_state, tenant_revision FROM tenant_registry_tenants " +
        "WHERE tenant_id = ? AND environment = ?",
        tenantId, environment,
      ).toArray()[0];
      if (!updatedTenant || updatedTenant.lifecycle_state !== targetState ||
          Number(updatedTenant.tenant_revision) !== nextTenantRevision) {
        throw Object.assign(new Error("Tenant Registry lifecycle fence conflict."), {
          code: "TENANT_REGISTRY_REVISION_CONFLICT",
        });
      }

      sql.exec(
        "INSERT INTO tenant_registry_events(" +
        "event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
        "event_type, from_state, to_state, catalog_revision, tenant_revision, " +
        "actor_or_service_identity, assertion_jti, reason_code, request_digest, policy_version, created_at) " +
        "VALUES(?, 'tenant', ?, ?, ?, ?, 'tenant.lifecycle.transitioned', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        eventId, tenantId, nextTenantRevision, tenantId, environment,
        tenant.lifecycle_state, targetState, nextCatalogRevision, nextTenantRevision,
        verified.subject, verified.jti, reasonCode, verified.targetDigest,
        tenant.policy_version, nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_registry_change_receipts(" +
        "change_id, tenant_id, request_digest, event_id, result_json, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?)",
        changeId, tenantId, verified.targetDigest, eventId, resultJson, nowMs,
      );
      sql.exec(
        "UPDATE tenant_registry_metadata SET value = ? WHERE key = 'catalog_revision'",
        String(nextCatalogRevision),
      );
      result = { ...baseResult, replayed: false };
    });
    return result;
  }



  async reservePermitAdmission({
    tenantId,
    projectId,
    taskId,
    expectedTenantRevision,
    operationType,
    schedulerNamespace,
    scheduledWindow,
    attemptNumber,
    permitJti,
    pauseEpoch,
    policyVersion,
    permitKeyPolicyRevision,
    requestDigest,
    assertion,
  }) {
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const nowMs = Date.now();
    const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    if (typeof tenantId !== "string" || !identifier.test(tenantId) ||
        typeof projectId !== "string" || !identifier.test(projectId) ||
        typeof taskId !== "string" || !identifier.test(taskId) ||
        typeof operationType !== "string" || !identifier.test(operationType) ||
        typeof schedulerNamespace !== "string" || !identifier.test(schedulerNamespace) ||
        typeof scheduledWindow !== "string" || !identifier.test(scheduledWindow) ||
        !Number.isSafeInteger(expectedTenantRevision) || expectedTenantRevision < 1 ||
        !Number.isSafeInteger(attemptNumber) || attemptNumber < 1 || attemptNumber > 8 ||
        typeof permitJti !== "string" || !/^esp-[A-Za-z0-9._:-]{1,124}$/.test(permitJti) ||
        !Number.isSafeInteger(pauseEpoch) || pauseEpoch < 0 ||
        typeof policyVersion !== "string" || !identifier.test(policyVersion) ||
        !Number.isSafeInteger(permitKeyPolicyRevision) || permitKeyPolicyRevision < 1 ||
        typeof requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(requestDigest) ||
        typeof assertion !== "string" || assertion.length > 4096 ||
        !Number.isSafeInteger(nowMs) || nowMs < 1) {
      throw Object.assign(new Error("Tenant Registry permit admission request rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }

    const target = {
      expectedTenantRevision,
      projectId,
      taskId,
      operationType,
      schedulerNamespace,
      scheduledWindow,
      attemptNumber,
      permitJti,
      pauseEpoch,
      policyVersion,
      permitKeyPolicyRevision,
      requestDigest,
    };
    const assertionKeys = this.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS;
    const assertionKeyPolicy = this.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY;
    if (typeof assertionKeys !== "string" || assertionKeys.length > 4096 ||
        typeof assertionKeyPolicy !== "string" || assertionKeyPolicy.length > 4096) {
      throw Object.assign(new Error("Tenant Registry permit-admission assertion policy is unavailable."), {
        code: "TENANT_REGISTRY_ASSERTION_REJECTED",
      });
    }
    const verified = await verifyTenantRegistryAssertion(
      assertionKeys,
      assertion,
      {
        subject: "tenant-registry-permit-admitter",
        operation: "reservePermitAdmission",
        environment,
        tenantId,
        target,
        nowMs,
      },
      assertionKeyPolicy,
    );

    const operationId = await deriveOperationId(
      environment, tenantId, operationType, schedulerNamespace, scheduledWindow,
    );
    const operationDigest = operationId.slice(3);
    const changeId = "pa-" + operationDigest;
    const resolutionChangeId = "pr-" + operationDigest;
    const resolutionEventId = "tr-resolved-" + operationDigest;
    const aggregateId = tenantId + ":" + operationId;
    const eventId = "tr-event-" + verified.jti;
    const sql = this.ctx.storage.sql;
    let result;

    this.ctx.storage.transactionSync(() => {
      const integrity = this.inspectIntegritySync();
      if (!integrity.ready) {
        throw Object.assign(new Error("Tenant Registry schema is not ready."), {
          code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
        });
      }
      const storedEnvironment = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
      ).toArray()[0]?.value;
      if (storedEnvironment !== environment) {
        throw Object.assign(new Error("Tenant Registry environment mismatch."), {
          code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
        });
      }

      const existingJti = sql.exec(
        "SELECT tenant_id, change_id, request_digest, event_id, result_json, operation " +
        "FROM tenant_registry_assertion_jtis WHERE jti = ?",
        verified.jti,
      ).toArray()[0];
      const existingRoot = sql.exec(
        "SELECT * FROM tenant_registry_permit_admissions WHERE tenant_id = ? AND operation_id = ?",
        tenantId,
        operationId,
      ).toArray()[0] ?? null;

      const assertRootMatches = root => {
        if (!root) {
          throw Object.assign(new Error("Tenant Registry permit JTI has no durable admission root."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        if (root.environment !== environment ||
            root.operation_id !== operationId ||
            root.operation_type !== operationType ||
            root.scheduler_namespace !== schedulerNamespace ||
            root.scheduled_window !== scheduledWindow ||
            root.project_id !== projectId ||
            root.task_id !== taskId ||
            Number(root.attempt_number) !== attemptNumber ||
            root.permit_jti !== permitJti ||
            root.request_digest !== requestDigest ||
            Number(root.tenant_revision) !== expectedTenantRevision ||
            Number(root.pause_epoch) !== pauseEpoch ||
            root.policy_version !== policyVersion ||
            Number(root.permit_key_policy_revision) !== permitKeyPolicyRevision) {
          throw Object.assign(new Error("Tenant Registry permit operation identity was reused with different content."), {
            code: "TENANT_REGISTRY_PERMIT_REPLAY_CONFLICT",
          });
        }
      };
      const assertReceiptAndEvent = (root, receipt, event, resultJson) => {
        if (!root || !receipt || !event ||
            receipt.tenant_id !== tenantId ||
            receipt.request_digest !== verified.targetDigest ||
            receipt.event_id !== root.event_id ||
            receipt.result_json !== resultJson ||
            event.event_id !== root.event_id ||
            event.tenant_id !== tenantId ||
            event.environment !== environment ||
            event.aggregate_type !== "permit_admission" ||
            event.aggregate_id !== aggregateId ||
            Number(event.aggregate_revision) !== 1 ||
            Number(event.tenant_revision) !== expectedTenantRevision ||
            event.to_state !== "RESERVED" ||
            event.request_digest !== requestDigest) {
          throw Object.assign(new Error("Tenant Registry permit admission receipt or event is inconsistent."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
      };
      const loadReceiptAndEvent = (root, eventId, resultJson) => {
        const receipt = sql.exec(
          "SELECT tenant_id, request_digest, event_id, result_json FROM tenant_registry_change_receipts WHERE change_id = ?",
          changeId,
        ).toArray()[0];
        const event = sql.exec(
          "SELECT event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
          "tenant_revision, to_state, request_digest FROM tenant_registry_events WHERE event_id = ?",
          eventId,
        ).toArray()[0];
        assertReceiptAndEvent(root, receipt, event, resultJson);
        return { receipt, event };
      };
      const scopeIsLocked = () => {
        const scope = { tenantId, environment, operationType, schedulerNamespace };
        const lock = sql.exec(
          "SELECT operation_id, environment FROM tenant_registry_operation_scope_locks " +
          "WHERE tenant_id = ? AND operation_type = ? AND scheduler_namespace = ?",
          tenantId, operationType, schedulerNamespace,
        ).toArray()[0] ?? null;
        const lockOwner = loadPermitAdmissionScopeLockOwner(sql, lock, scope);
        const resolution = loadPermitAdmissionResolution(sql, existingRoot, scope);
        if (lock) {
          if (lock.operation_id === operationId) {
            if (resolution) {
              throw Object.assign(new Error("Tenant Registry resolved admission still owns its scope lock."), {
                code: "TENANT_REGISTRY_STATE_CORRUPT",
              });
            }
            return true;
          }
          if (!resolution || !lockOwner) {
            throw Object.assign(new Error("Tenant Registry unresolved admission lost its scope lock."), {
              code: "TENANT_REGISTRY_STATE_CORRUPT",
            });
          }
          return false;
        }
        if (!resolution) {
          throw Object.assign(new Error("Tenant Registry scope lock is absent without a valid completion receipt."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        return false;
      };
      const consumeJti = (eventId, resultJson) => sql.exec(
        "INSERT INTO tenant_registry_assertion_jtis(" +
        "jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
        "tenant_id, change_id, request_digest, event_id, result_json) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verified.jti, "tenant-registry-control-plane", verified.subject,
        verified.operation, verified.kid, verified.issuedAt, verified.expiresAt,
        nowMs, tenantId, changeId, verified.targetDigest, eventId, resultJson,
      );

      if (existingJti) {
        if (existingJti.tenant_id !== tenantId ||
            existingJti.change_id !== changeId ||
            existingJti.request_digest !== verified.targetDigest ||
            existingJti.operation !== "reservePermitAdmission" ||
            !existingJti.event_id || !existingJti.result_json) {
          throw Object.assign(new Error("Tenant Registry permit assertion JTI replay conflict."), {
            code: "TENANT_REGISTRY_JTI_REPLAY_CONFLICT",
          });
        }
        assertRootMatches(existingRoot);
        const { receipt } = loadReceiptAndEvent(
          existingRoot,
          existingJti.event_id,
          existingJti.result_json,
        );
        if (existingJti.event_id !== existingRoot.event_id ||
            existingJti.result_json !== receipt.result_json) {
          throw Object.assign(new Error("Tenant Registry permit JTI result is inconsistent."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        result = {
          ...JSON.parse(existingJti.result_json),
          replayed: true,
          scopeLocked: scopeIsLocked(),
        };
        return;
      }

      if (existingRoot) {
        assertRootMatches(existingRoot);
        const priorJti = sql.exec(
          "SELECT result_json FROM tenant_registry_assertion_jtis WHERE event_id = ? ORDER BY consumed_at LIMIT 1",
          existingRoot.event_id,
        ).toArray()[0];
        if (!priorJti?.result_json) {
          throw Object.assign(new Error("Tenant Registry permit admission has no assertion receipt."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        const { receipt, event } = loadReceiptAndEvent(
          existingRoot,
          existingRoot.event_id,
          priorJti.result_json,
        );
        consumeJti(existingRoot.event_id, priorJti.result_json);
        result = {
          ...JSON.parse(priorJti.result_json),
          replayed: true,
          scopeLocked: scopeIsLocked(),
        };
        return;
      }

      const tenant = sql.exec(
        "SELECT lifecycle_state, tenant_revision, policy_version, pause_epoch FROM tenant_registry_tenants " +
        "WHERE tenant_id = ? AND environment = ?",
        tenantId,
        environment,
      ).toArray()[0];
      if (!tenant || tenant.lifecycle_state !== "active") {
        throw Object.assign(new Error("Tenant Registry lifecycle fence denies new permit admission."), {
          code: "TENANT_REGISTRY_PERMIT_ADMISSION_CLOSED",
        });
      }
      const currentTenantRevision = Number(tenant.tenant_revision);
      if (!Number.isSafeInteger(currentTenantRevision) || currentTenantRevision < 1) {
        throw Object.assign(new Error("Tenant Registry tenant revision is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      if (currentTenantRevision !== expectedTenantRevision) {
        throw Object.assign(new Error("Tenant Registry permit admission tenant revision is stale."), {
          code: "TENANT_REGISTRY_REVISION_CONFLICT",
        });
      }
      if (tenant.policy_version !== policyVersion) {
        throw Object.assign(new Error("Tenant Registry permit admission policy version is stale."), {
          code: "TENANT_REGISTRY_POLICY_VERSION_CONFLICT",
        });
      }
      const currentPauseEpoch = Number(tenant.pause_epoch);
      if (!Number.isSafeInteger(currentPauseEpoch) || currentPauseEpoch < 0) {
        throw Object.assign(new Error("Tenant Registry pause epoch is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      if (currentPauseEpoch !== pauseEpoch) {
        throw Object.assign(new Error("Tenant Registry permit admission pause epoch is stale."), {
          code: "TENANT_REGISTRY_PAUSE_EPOCH_CONFLICT",
        });
      }
      const currentPermitKeyPolicyRevision = Number(sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'permit_key_policy_revision'",
      ).toArray()[0]?.value);
      if (!Number.isSafeInteger(currentPermitKeyPolicyRevision) ||
          currentPermitKeyPolicyRevision < 1) {
        throw Object.assign(new Error("Tenant Registry permit-key policy revision is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      if (currentPermitKeyPolicyRevision !== permitKeyPolicyRevision) {
        throw Object.assign(new Error("Tenant Registry permit-key policy revision is stale."), {
          code: "TENANT_REGISTRY_PERMIT_KEY_POLICY_CONFLICT",
        });
      }

      const catalogRevision = Number(sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'catalog_revision'",
      ).toArray()[0]?.value);
      if (!Number.isSafeInteger(catalogRevision) || catalogRevision < 0) {
        throw Object.assign(new Error("Tenant Registry catalog revision is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      const scopeRoot = sql.exec(
        "SELECT operation_id FROM tenant_registry_operation_scope_locks " +
        "WHERE tenant_id = ? AND operation_type = ? AND scheduler_namespace = ?",
        tenantId,
        operationType,
        schedulerNamespace,
      ).toArray()[0] ?? null;
      if (scopeRoot) {
        if (scopeRoot.operation_id !== operationId) {
          throw Object.assign(new Error("Tenant Registry operation scope already has an unresolved admission root."), {
            code: "TENANT_REGISTRY_OPERATION_SCOPE_BUSY",
          });
        }
        throw Object.assign(new Error("Tenant Registry scope lock exists without its immutable admission root."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }

      const taskScopeSeal = sql.exec(
        "SELECT seal_state FROM tenant_registry_task_scope_seals WHERE tenant_id=? AND project_id=? AND task_id=?",
        tenantId, projectId, taskId,
      ).toArray()[0] ?? null;
      if (taskScopeSeal) {
        throw Object.assign(new Error("Tenant Registry Task scope has already been sealed."), {
          code: "TENANT_REGISTRY_TASK_SCOPE_ALREADY_SEALED",
        });
      }

      const baseResult = {
        accepted: true,
        tenantId,
        environment,
        operationId,
        operationType,
        projectId,
        taskId,
        schedulerNamespace,
        scheduledWindow,
        attemptNumber,
        permitJti,
        requestDigest,
        tenantRevision: currentTenantRevision,
        pauseEpoch: currentPauseEpoch,
        policyVersion,
        permitKeyPolicyRevision,
        permitSigningEnabled: false,
        permitIssued: false,
        scopeLocked: true,
        admissionId: changeId,
        eventId,
      };
      const resultJson = JSON.stringify(baseResult);
      sql.exec(
        "INSERT INTO tenant_registry_permit_admissions(" +
        "tenant_id, environment, operation_id, operation_type, scheduler_namespace, scheduled_window, " +
        "task_id, project_id, attempt_number, permit_jti, request_digest, tenant_revision, pause_epoch, " +
        "policy_version, permit_key_policy_revision, event_id, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        tenantId, environment, operationId, operationType, schedulerNamespace, scheduledWindow,
        taskId, projectId, attemptNumber, permitJti, requestDigest, currentTenantRevision,
        currentPauseEpoch, policyVersion, permitKeyPolicyRevision, eventId, nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_registry_events(" +
        "event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
        "event_type, from_state, to_state, catalog_revision, tenant_revision, " +
        "actor_or_service_identity, assertion_jti, reason_code, request_digest, policy_version, created_at) " +
        "VALUES(?, 'permit_admission', ?, 1, ?, ?, 'tenant.permit.admission.reserved', NULL, 'RESERVED', ?, ?, ?, ?, " +
        "'permit_admission_reserved', ?, ?, ?)",
        eventId, aggregateId, tenantId, environment, catalogRevision, currentTenantRevision,
        verified.subject, verified.jti, requestDigest, policyVersion, nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_registry_change_receipts(" +
        "change_id, tenant_id, request_digest, event_id, result_json, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?)",
        changeId, tenantId, verified.targetDigest, eventId, resultJson, nowMs,
      );
      consumeJti(eventId, resultJson);
      sql.exec(
        "INSERT INTO tenant_registry_operation_scope_locks(" +
        "tenant_id, environment, operation_type, scheduler_namespace, operation_id, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?)",
        tenantId, environment, operationType, schedulerNamespace, operationId, nowMs,
      );
      result = { ...baseResult, replayed: false, scopeLocked: true };
    });
    return result;
  }


  async resolvePermitAdmission({
    tenantId,
    operationType,
    schedulerNamespace,
    scheduledWindow,
  } = {}) {
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    if (typeof tenantId !== "string" || !identifier.test(tenantId) ||
        typeof operationType !== "string" || !identifier.test(operationType) ||
        typeof schedulerNamespace !== "string" || !identifier.test(schedulerNamespace) ||
        typeof scheduledWindow !== "string" || !identifier.test(scheduledWindow)) {
      throw Object.assign(new Error("Tenant Registry permit resolution request rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }

    const operationId = await deriveOperationId(
      environment, tenantId, operationType, schedulerNamespace, scheduledWindow,
    );
    const operationDigest = operationId.slice(3);
    const changeId = "pr-" + operationDigest;
    const eventId = "tr-resolved-" + operationDigest;
    const aggregateId = tenantId + ":" + operationId;
    const sql = this.ctx.storage.sql;
    const root = sql.exec(
      "SELECT * FROM tenant_registry_permit_admissions WHERE tenant_id = ? AND operation_id = ?",
      tenantId,
      operationId,
    ).toArray()[0] ?? null;
    if (!root) return { resolved: false, replayed: false, reason: "ADMISSION_NOT_FOUND" };
    if (root.environment !== environment ||
        root.operation_type !== operationType ||
        root.scheduler_namespace !== schedulerNamespace ||
        root.scheduled_window !== scheduledWindow) {
      throw Object.assign(new Error("Tenant Registry permit resolution scope mismatch."), {
        code: "TENANT_REGISTRY_STATE_CORRUPT",
      });
    }

    const scope = { tenantId, environment, operationType, schedulerNamespace };
    const existingLock = sql.exec(
      "SELECT operation_id, environment FROM tenant_registry_operation_scope_locks " +
      "WHERE tenant_id = ? AND operation_type = ? AND scheduler_namespace = ?",
      tenantId, operationType, schedulerNamespace,
    ).toArray()[0] ?? null;
    const lockOwner = loadPermitAdmissionScopeLockOwner(sql, existingLock, scope);
    const priorResolution = loadPermitAdmissionResolution(sql, root, scope);
    if (priorResolution) {
      if (existingLock?.operation_id === operationId) {
        throw Object.assign(new Error("Tenant Registry resolved admission still owns its scope lock."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      return { ...priorResolution, replayed: true };
    }
    if (!existingLock) {
      throw Object.assign(new Error("Tenant Registry scope is unlocked without a valid resolution receipt."), {
        code: "TENANT_REGISTRY_STATE_CORRUPT",
      });
    }
    if (existingLock.operation_id !== operationId || !lockOwner) {
      throw Object.assign(new Error("Tenant Registry operation scope lock is inconsistent."), {
        code: "TENANT_REGISTRY_STATE_CORRUPT",
      });
    }

    const ledgerNamespace = this.env.ORCHESTRATOR_LEDGER;
    if (!ledgerNamespace?.get || !ledgerNamespace?.idFromName) {
      return { resolved: false, replayed: false, reason: "LEDGER_BINDING_UNAVAILABLE" };
    }
    let ledgerReceipt;
    try {
      const ledger = ledgerNamespace.get(ledgerNamespace.idFromName(ORCHESTRATOR_LEDGER_OBJECT_NAME));
      ledgerReceipt = await ledger.getTerminalTaskReceipt({
        taskId: root.task_id,
        tenantId,
        projectId: root.project_id,
      });
    } catch {
      return { resolved: false, replayed: false, reason: "LEDGER_RECEIPT_UNAVAILABLE" };
    }
    if (!ledgerReceipt || ledgerReceipt.found !== true) {
      return { resolved: false, replayed: false, reason: "TASK_NOT_FOUND" };
    }
    const completionReview = ledgerReceipt.completionReview;
    const completionReviewValid = ledgerReceipt.state !== "COMPLETED" || (
      completionReview && typeof completionReview === "object" &&
      !Array.isArray(completionReview) &&
      typeof completionReview.reviewRequestId === "string" && completionReview.reviewRequestId.length > 0 &&
      typeof completionReview.completionReviewReceiptId === "string" && completionReview.completionReviewReceiptId.length > 0 &&
      ["SUPPORTED", "PROVISIONALLY_SUPPORTED"].includes(completionReview.reviewOutcome) &&
      typeof completionReview.reviewReportDigest === "string" && /^[a-f0-9]{64}$/.test(completionReview.reviewReportDigest) &&
      typeof completionReview.reviewerId === "string" && completionReview.reviewerId.length > 0 &&
      typeof completionReview.reviewerJti === "string" && completionReview.reviewerJti.length > 0 &&
      typeof completionReview.reviewerKeyId === "string" && completionReview.reviewerKeyId.length > 0 &&
      completionReview.reviewerRole === "reviewer" &&
      completionReview.reviewerOperation === "submitCompletionReview" &&
      Number.isSafeInteger(completionReview.reviewerIssuedAt) &&
      Number.isSafeInteger(completionReview.reviewerExpiresAt) &&
      completionReview.reviewerExpiresAt > completionReview.reviewerIssuedAt &&
      Number.isSafeInteger(completionReview.reviewerConsumedAt) &&
      completionReview.reviewerConsumedAt >= completionReview.reviewerIssuedAt - 5 &&
      completionReview.reviewerConsumedAt <= completionReview.reviewerExpiresAt + 5 &&
      typeof completionReview.reviewerAssertionDigest === "string" && /^[a-f0-9]{64}$/.test(completionReview.reviewerAssertionDigest) &&
      Number.isSafeInteger(completionReview.reviewerLeaseGeneration) && completionReview.reviewerLeaseGeneration > 0 &&
      typeof completionReview.commitSha === "string" && /^[a-f0-9]{40}$/.test(completionReview.commitSha) &&
      typeof completionReview.evidenceDigest === "string" && /^[a-f0-9]{64}$/.test(completionReview.evidenceDigest) &&
      typeof completionReview.policyVersion === "string" && completionReview.policyVersion.length > 0 &&
      (completionReview.reviewOutcome === "PROVISIONALLY_SUPPORTED"
        ? completionReview.provisionalCompletionAuthorized === true &&
          completionReview.provisionalCompletionPolicyVersion === completionReview.policyVersion
        : completionReview.provisionalCompletionAuthorized === false &&
          completionReview.provisionalCompletionPolicyVersion === "") &&
      Number.isSafeInteger(completionReview.taskVersionBefore) &&
      Number.isSafeInteger(completionReview.taskVersionAfter) &&
      completionReview.taskVersionBefore > 0 &&
      completionReview.taskVersionAfter === completionReview.taskVersionBefore + 1 &&
      Number.isSafeInteger(completionReview.reviewReceiptCreatedAt) &&
      completionReview.reviewReceiptCreatedAt > 0
    );
    if (ledgerReceipt.valid !== true ||
        ledgerReceipt.receiptVersion !== 2 ||
        ledgerReceipt.taskId !== root.task_id ||
        ledgerReceipt.tenantId !== tenantId ||
        ledgerReceipt.projectId !== root.project_id ||
        !completionReviewValid) {
      return {
        resolved: false,
        replayed: false,
        operatorHold: true,
        reason: "LEDGER_RECEIPT_INVALID",
      };
    }
    const receiptPayload = {
      receiptVersion: 2,
      taskId: ledgerReceipt.taskId,
      tenantId: ledgerReceipt.tenantId,
      projectId: ledgerReceipt.projectId,
      state: ledgerReceipt.state,
      version: ledgerReceipt.version,
      updatedAt: ledgerReceipt.updatedAt,
      admissionId: ledgerReceipt.admissionId,
      admissionJti: ledgerReceipt.admissionJti,
      taskDigest: ledgerReceipt.taskDigest,
      grantDigest: ledgerReceipt.grantDigest,
      completionReview,
    };
    if (ledgerReceipt.receiptDigest !== await sha256Canonical(receiptPayload)) {
      return {
        resolved: false,
        replayed: false,
        operatorHold: true,
        reason: "LEDGER_RECEIPT_INVALID",
      };
    }
    if (ledgerReceipt.terminal !== true) {
      return { resolved: false, replayed: false, reason: "TASK_NOT_TERMINAL", state: ledgerReceipt.state };
    }
    if (ledgerReceipt.state !== "COMPLETED") {
      return {
        resolved: false,
        replayed: false,
        operatorHold: true,
        reason: "TERMINAL_TASK_REQUIRES_ADJUDICATION",
        state: ledgerReceipt.state,
      };
    }


    const directoryNamespace = this.env.TENANT_DIRECTORY;
    if (!directoryNamespace?.get || !directoryNamespace?.idFromName) {
      return { resolved: false, replayed: false, reason: "DIRECTORY_BINDING_UNAVAILABLE" };
    }
    let directoryReceipt;
    try {
      const directory = directoryNamespace.get(directoryNamespace.idFromName(tenantId));
      directoryReceipt = await directory.getRegistryOperationReceipt({
        operationId: root.operation_id,
        tenantId,
        environment,
        requestDigest: root.request_digest,
      });
    } catch {
      return { resolved: false, replayed: false, reason: "DIRECTORY_RECEIPT_UNAVAILABLE" };
    }
    if (!directoryReceipt || directoryReceipt.found !== true) {
      return { resolved: false, replayed: false, reason: "DIRECTORY_OPERATION_NOT_FOUND" };
    }
    if (directoryReceipt.valid !== true ||
        directoryReceipt.environment !== environment ||
        directoryReceipt.tenantId !== tenantId ||
        directoryReceipt.operationId !== root.operation_id ||
        directoryReceipt.requestDigest !== root.request_digest ||
        !Number.isSafeInteger(directoryReceipt.attemptNumber) ||
        directoryReceipt.attemptNumber !== Number(root.attempt_number) ||
        typeof directoryReceipt.eventId !== "string" ||
        directoryReceipt.eventId.length < 1 ||
        !Number.isSafeInteger(directoryReceipt.eventRevision) ||
        directoryReceipt.eventRevision < 1) {
      return {
        resolved: false,
        replayed: false,
        operatorHold: true,
        reason: "DIRECTORY_RECEIPT_INVALID",
      };
    }
    if (directoryReceipt.terminal === true &&
        directoryReceipt.sourceLedgerReceiptDigest !== ledgerReceipt.receiptDigest) {
      return {
        resolved: false,
        replayed: false,
        operatorHold: true,
        reason: "DIRECTORY_RECEIPT_INVALID",
      };
    }
    if (directoryReceipt.terminal !== true ||
        directoryReceipt.operationState !== "COMPLETED" ||
        directoryReceipt.outboxState !== "ACKNOWLEDGED" ||
        directoryReceipt.eventRevision < 2) {
      return {
        resolved: false,
        replayed: false,
        reason: "DIRECTORY_OPERATION_NOT_TERMINAL",
        operationState: directoryReceipt.operationState,
        outboxState: directoryReceipt.outboxState,
      };
    }

    const nowMs = Date.now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 1) {
      throw Object.assign(new Error("Tenant Registry clock is invalid."), {
        code: "TENANT_REGISTRY_STATE_CORRUPT",
      });
    }
    let result;
    this.ctx.storage.transactionSync(() => {
      const integrity = this.inspectIntegritySync();
      if (!integrity.ready) {
        throw Object.assign(new Error("Tenant Registry schema is not ready."), {
          code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
        });
      }
      const storedEnvironment = sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
      ).toArray()[0]?.value;
      if (storedEnvironment !== environment) {
        throw Object.assign(new Error("Tenant Registry environment mismatch."), {
          code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
        });
      }
      const currentRoot = sql.exec(
        "SELECT * FROM tenant_registry_permit_admissions WHERE tenant_id = ? AND operation_id = ?",
        tenantId, operationId,
      ).toArray()[0];
      const currentLock = sql.exec(
        "SELECT operation_id, environment FROM tenant_registry_operation_scope_locks " +
        "WHERE tenant_id = ? AND operation_type = ? AND scheduler_namespace = ?",
        tenantId, operationType, schedulerNamespace,
      ).toArray()[0] ?? null;
      if (!currentRoot ||
          currentRoot.task_id !== root.task_id ||
          currentRoot.project_id !== root.project_id ||
          currentRoot.event_id !== root.event_id ||
          currentRoot.request_digest !== root.request_digest ||
          currentRoot.scheduled_window !== root.scheduled_window) {
        throw Object.assign(new Error("Tenant Registry permit root changed during resolution."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      const transactionLockOwner = loadPermitAdmissionScopeLockOwner(sql, currentLock, scope);
      const concurrentResolution = loadPermitAdmissionResolution(sql, currentRoot, scope);
      if (concurrentResolution) {
        if (currentLock?.operation_id === operationId) {
          throw Object.assign(new Error("Tenant Registry resolved admission still owns its scope lock."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        result = { ...concurrentResolution, replayed: true };
        return;
      }
      if (!currentLock || currentLock.operation_id !== operationId || !transactionLockOwner) {
        throw Object.assign(new Error("Tenant Registry operation scope lock changed during resolution."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }

      const catalogRevision = Number(sql.exec(
        "SELECT value FROM tenant_registry_metadata WHERE key = 'catalog_revision'",
      ).toArray()[0]?.value);
      if (!Number.isSafeInteger(catalogRevision) || catalogRevision < 0) {
        throw Object.assign(new Error("Tenant Registry catalog revision is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      const baseResult = {
        resolved: true,
        tenantId,
        environment,
        operationId,
        operationType,
        schedulerNamespace,
        scheduledWindow,
        taskId: root.task_id,
        projectId: root.project_id,
        terminalState: "COMPLETED",
        admissionId: ledgerReceipt.admissionId,
        admissionJti: ledgerReceipt.admissionJti,
        receiptDigest: ledgerReceipt.receiptDigest,
        resolutionEventId: eventId,
        resolvedAt: nowMs,
      };
      const resultJson = JSON.stringify(baseResult);
      sql.exec(
        "INSERT INTO tenant_registry_events(" +
        "event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
        "event_type, from_state, to_state, catalog_revision, tenant_revision, " +
        "actor_or_service_identity, assertion_jti, reason_code, request_digest, policy_version, created_at) " +
        "VALUES(?, 'permit_admission', ?, 2, ?, ?, 'tenant.permit.admission.resolved', 'RESERVED', 'COMPLETED', ?, ?, " +
        "'orchestrator-ledger', ?, 'ledger_task_completed', ?, ?, ?)",
        eventId, aggregateId, tenantId, environment, catalogRevision, currentRoot.tenant_revision,
        ledgerReceipt.admissionJti, currentRoot.request_digest, currentRoot.policy_version, nowMs,
      );
      sql.exec(
        "INSERT INTO tenant_registry_change_receipts(" +
        "change_id, tenant_id, request_digest, event_id, result_json, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?)",
        changeId, tenantId, ledgerReceipt.receiptDigest, eventId, resultJson, nowMs,
      );
      sql.exec(
        "DELETE FROM tenant_registry_operation_scope_locks " +
        "WHERE tenant_id = ? AND operation_type = ? AND scheduler_namespace = ? AND operation_id = ?",
        tenantId, operationType, schedulerNamespace, operationId,
      );
      const remainingLock = sql.exec(
        "SELECT operation_id FROM tenant_registry_operation_scope_locks " +
        "WHERE tenant_id = ? AND operation_type = ? AND scheduler_namespace = ?",
        tenantId, operationType, schedulerNamespace,
      ).toArray()[0];
      if (remainingLock) {
        throw Object.assign(new Error("Tenant Registry operation scope lock was not released."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }
      result = { ...baseResult, replayed: false };
    });
    return result;
  }

  async listPendingPermitAdmissions(input = {}) {
    const allowedKeys = new Set(["cursor", "limit", "taskScope"]);
    const actualKeys = Object.keys(input ?? {});
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        actualKeys.some(key => !allowedKeys.has(key))) {
      return { found: false, valid: false, reason: "INVALID_DISCOVERY_REQUEST" };
    }
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const limit = input.limit ?? 25;
    const cursor = input.cursor ?? null;
    const taskScope = input.taskScope ?? null;
    const taskScopeValid = taskScope === null || isValidRegistryTaskScope(taskScope);
    if (!ENVIRONMENTS.has(environment) || !taskScopeValid ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (cursor !== null && (
          !cursor || typeof cursor !== "object" || Array.isArray(cursor) ||
          Object.keys(cursor).length !== 2 ||
          !Object.prototype.hasOwnProperty.call(cursor, "createdAt") ||
          !Object.prototype.hasOwnProperty.call(cursor, "operationId") ||
          !Number.isSafeInteger(cursor.createdAt) || cursor.createdAt < 1 ||
          typeof cursor.operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(cursor.operationId)
        ))) {
      return { found: false, valid: false, reason: "INVALID_DISCOVERY_REQUEST" };
    }

    const integrity = this.inspectIntegritySync();
    if (!integrity.ready) {
      throw Object.assign(new Error("Tenant Registry schema is not ready."), {
        code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
      });
    }
    const sql = this.ctx.storage.sql;
    const storedEnvironment = sql.exec(
      "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
    ).toArray()[0]?.value;
    if (storedEnvironment !== environment) {
      throw Object.assign(new Error("Tenant Registry environment mismatch."), {
        code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
      });
    }

    const predicates = ["environment=?"];
    const queryParams = [environment];
    if (taskScope) {
      predicates.push("tenant_id=?", "project_id=?", "task_id=?");
      queryParams.push(taskScope.tenantId, taskScope.projectId, taskScope.taskId);
    }
    if (cursor) {
      predicates.push("(created_at>? OR (created_at=? AND operation_id>?))");
      queryParams.push(cursor.createdAt, cursor.createdAt, cursor.operationId);
    }
    queryParams.push(limit + 1);
    const rows = sql.exec(
      "SELECT * FROM tenant_registry_permit_admissions WHERE " + predicates.join(" AND ") +
      " ORDER BY created_at, operation_id LIMIT ?",
      ...queryParams,
    ).toArray();
    const pageRows = rows.slice(0, limit);
    const admissions = [];

    for (const root of pageRows) {
      if (root.environment !== environment ||
          typeof root.tenant_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(root.tenant_id) ||
          typeof root.operation_id !== "string" || !/^op-[a-f0-9]{64}$/.test(root.operation_id) ||
          typeof root.request_digest !== "string" || !/^[a-f0-9]{64}$/.test(root.request_digest)) {
        throw Object.assign(new Error("Tenant Registry pending admission root is corrupt."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }

      const scope = {
        tenantId: root.tenant_id,
        environment,
        operationType: root.operation_type,
        schedulerNamespace: root.scheduler_namespace,
      };
      const lock = sql.exec(
        "SELECT operation_id, environment FROM tenant_registry_operation_scope_locks " +
        "WHERE tenant_id=? AND operation_type=? AND scheduler_namespace=?",
        root.tenant_id, root.operation_type, root.scheduler_namespace,
      ).toArray()[0] ?? null;
      const resolution = loadPermitAdmissionResolution(sql, root, scope);
      if (resolution) {
        if (lock?.operation_id === root.operation_id) {
          throw Object.assign(new Error("Resolved Tenant Registry admission still owns its Scope Lock."), {
            code: "TENANT_REGISTRY_STATE_CORRUPT",
          });
        }
        continue;
      }
      const lockOwner = loadPermitAdmissionScopeLockOwner(sql, lock, scope);
      if (!lock || lock.operation_id !== root.operation_id || !lockOwner) {
        throw Object.assign(new Error("Unresolved Tenant Registry admission has no exact Scope Lock."), {
          code: "TENANT_REGISTRY_STATE_CORRUPT",
        });
      }

      const acceptance = await this.getPermitAdmissionAcceptanceReceipt({
        tenantId: root.tenant_id,
        operationId: root.operation_id,
        requestDigest: root.request_digest,
      });
      if (!acceptance.found || !acceptance.valid ||
          acceptance.environment !== environment ||
          acceptance.operationId !== root.operation_id ||
          acceptance.tenantId !== root.tenant_id ||
          acceptance.registryOperationDigest !== root.request_digest ||
          acceptance.operationType !== root.operation_type ||
          acceptance.projectId !== root.project_id ||
          acceptance.taskId !== root.task_id ||
          acceptance.schedulerNamespace !== root.scheduler_namespace ||
          acceptance.scheduledWindow !== root.scheduled_window ||
          acceptance.attemptNumber !== Number(root.attempt_number) ||
          typeof acceptance.acceptanceReceiptDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(acceptance.acceptanceReceiptDigest)) {
        return {
          found: false,
          valid: false,
          reason: "PENDING_ADMISSION_ACCEPTANCE_INVALID",
        };
      }
      admissions.push({
        tenantId: root.tenant_id,
        environment,
        operationId: root.operation_id,
        operationType: root.operation_type,
        projectId: root.project_id,
        taskId: root.task_id,
        schedulerNamespace: root.scheduler_namespace,
        scheduledWindow: root.scheduled_window,
        attemptNumber: Number(root.attempt_number),
        permitJti: root.permit_jti,
        requestDigest: root.request_digest,
        tenantRevision: Number(root.tenant_revision),
        pauseEpoch: Number(root.pause_epoch),
        policyVersion: root.policy_version,
        permitKeyPolicyRevision: Number(root.permit_key_policy_revision),
        admissionId: "pa-" + root.operation_id.slice(3),
        eventId: root.event_id,
        createdAt: Number(root.created_at),
        acceptanceReceiptDigest: acceptance.acceptanceReceiptDigest,
      });
    }

    const lastScanned = pageRows[pageRows.length - 1];
    const nextCursor = rows.length > limit && lastScanned
      ? { createdAt: Number(lastScanned.created_at), operationId: lastScanned.operation_id }
      : null;
    return { found: true, environment, admissions, nextCursor };
  }

  async getPermitAdmissionAcceptanceReceipt({ tenantId, operationId, requestDigest } = {}) {
    const environment = this.env.TENANT_REGISTRY_ENVIRONMENT;
    const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    if (typeof tenantId !== "string" || !identifier.test(tenantId) ||
        typeof operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(operationId) ||
        typeof requestDigest !== "string" || !/^[a-f0-9]{64}$/.test(requestDigest) ||
        !ENVIRONMENTS.has(environment)) {
      throw Object.assign(new Error("Tenant Registry acceptance receipt lookup rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }

    const integrity = this.inspectIntegritySync();
    if (!integrity.ready) {
      throw Object.assign(new Error("Tenant Registry schema is not ready."), {
        code: "TENANT_REGISTRY_SCHEMA_CORRUPT",
      });
    }
    const sql = this.ctx.storage.sql;
    const storedEnvironment = sql.exec(
      "SELECT value FROM tenant_registry_metadata WHERE key = 'environment'",
    ).toArray()[0]?.value;
    if (storedEnvironment !== environment) {
      throw Object.assign(new Error("Tenant Registry environment mismatch."), {
        code: "TENANT_REGISTRY_ENVIRONMENT_MISMATCH",
      });
    }

    const root = sql.exec(
      "SELECT * FROM tenant_registry_permit_admissions WHERE tenant_id=? AND operation_id=?",
      tenantId, operationId,
    ).toArray()[0] ?? null;
    if (!root) return { found: false, valid: false, reason: "TENANT_REGISTRY_ADMISSION_NOT_FOUND" };

    const changeId = "pa-" + operationId.slice(3);
    const aggregateId = tenantId + ":" + operationId;
    const receipt = sql.exec(
      "SELECT change_id, tenant_id, request_digest, event_id, result_json, created_at " +
      "FROM tenant_registry_change_receipts WHERE change_id=?",
      changeId,
    ).toArray()[0] ?? null;
    const event = sql.exec(
      "SELECT event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
      "event_type, from_state, to_state, catalog_revision, tenant_revision, actor_or_service_identity, " +
      "assertion_jti, reason_code, request_digest, policy_version, created_at " +
      "FROM tenant_registry_events WHERE event_id=?",
      root.event_id,
    ).toArray()[0] ?? null;
    const assertion = event ? sql.exec(
      "SELECT jti, issuer, subject, operation, key_id, issued_at, expires_at, consumed_at, " +
      "tenant_id, change_id, request_digest, event_id, result_json " +
      "FROM tenant_registry_assertion_jtis WHERE event_id=? AND operation='reservePermitAdmission' " +
      "ORDER BY consumed_at LIMIT 1",
      event.event_id,
    ).toArray()[0] ?? null : null;
    const lock = sql.exec(
      "SELECT operation_id, environment FROM tenant_registry_operation_scope_locks " +
      "WHERE tenant_id=? AND operation_type=? AND scheduler_namespace=?",
      tenantId, root.operation_type,
      root.scheduler_namespace,
    ).toArray()[0] ?? null;

    let storedResult = null;
    try {
      storedResult = JSON.parse(receipt?.result_json ?? "");
    } catch {
      storedResult = null;
    }
    const expectedResult = {
      accepted: true,
      tenantId,
      environment,
      operationId,
      operationType: root.operation_type,
      projectId: root.project_id,
      taskId: root.task_id,
      schedulerNamespace: root.scheduler_namespace,
      scheduledWindow: root.scheduled_window,
      attemptNumber: Number(root.attempt_number),
      permitJti: root.permit_jti,
      requestDigest: root.request_digest,
      tenantRevision: Number(root.tenant_revision),
      pauseEpoch: Number(root.pause_epoch),
      policyVersion: root.policy_version,
      permitKeyPolicyRevision: Number(root.permit_key_policy_revision),
      permitSigningEnabled: false,
      permitIssued: false,
      scopeLocked: true,
      admissionId: changeId,
      eventId: root.event_id,
    };
    const valid = Boolean(
      root.environment === environment &&
      root.request_digest === requestDigest &&
      Number.isSafeInteger(Number(root.attempt_number)) &&
      Number(root.attempt_number) >= 1 &&
      Number(root.attempt_number) <= 8 &&
      Number.isSafeInteger(Number(root.tenant_revision)) &&
      Number(root.tenant_revision) > 0 &&
      Number.isSafeInteger(Number(root.pause_epoch)) &&
      Number(root.pause_epoch) >= 0 &&
      Number.isSafeInteger(Number(root.permit_key_policy_revision)) &&
      Number(root.permit_key_policy_revision) > 0 &&
      receipt && receipt.change_id === changeId &&
      receipt.tenant_id === tenantId &&
      /^[a-f0-9]{64}$/.test(receipt.request_digest ?? "") &&
      receipt.event_id === root.event_id &&
      receipt.result_json === JSON.stringify(expectedResult) &&
      storedResult && JSON.stringify(storedResult) === receipt.result_json &&
      assertion && assertion.issuer === "tenant-registry-control-plane" &&
      assertion.subject === "tenant-registry-permit-admitter" &&
      assertion.operation === "reservePermitAdmission" &&
      assertion.tenant_id === tenantId &&
      assertion.change_id === changeId &&
      assertion.request_digest === receipt.request_digest &&
      assertion.event_id === root.event_id &&
      assertion.result_json === receipt.result_json &&
      assertion.jti === event.assertion_jti &&
      event.event_id === root.event_id &&
      event.aggregate_type === "permit_admission" &&
      event.aggregate_id === aggregateId &&
      Number(event.aggregate_revision) === 1 &&
      event.tenant_id === tenantId &&
      event.environment === environment &&
      event.event_type === "tenant.permit.admission.reserved" &&
      event.from_state === null &&
      event.to_state === "RESERVED" &&
      event.actor_or_service_identity === "tenant-registry-permit-admitter" &&
      event.reason_code === "permit_admission_reserved" &&
      event.request_digest === requestDigest &&
      event.policy_version === root.policy_version &&
      Number(event.tenant_revision) === Number(root.tenant_revision) &&
      Number(event.created_at) === Number(root.created_at) &&
      Number(receipt.created_at) === Number(root.created_at) &&
      lock?.operation_id === operationId &&
      lock.environment === environment
    );
    if (!valid) {
      return { found: true, valid: false, reason: "TENANT_REGISTRY_ACCEPTANCE_RECEIPT_INVALID" };
    }

    const receiptPayload = {
      v: 1,
      type: "tenant-registry.permit-admission.acceptance",
      admissionId: changeId,
      tenantId,
      environment,
      operationId,
      operationType: root.operation_type,
      projectId: root.project_id,
      taskId: root.task_id,
      schedulerNamespace: root.scheduler_namespace,
      scheduledWindow: root.scheduled_window,
      attemptNumber: Number(root.attempt_number),
      permitJti: root.permit_jti,
      registryOperationDigest: root.request_digest,
      tenantRevision: Number(root.tenant_revision),
      pauseEpoch: Number(root.pause_epoch),
      policyVersion: root.policy_version,
      permitKeyPolicyRevision: Number(root.permit_key_policy_revision),
      acceptanceEvent: {
        eventId: event.event_id,
        aggregateId: event.aggregate_id,
        aggregateRevision: Number(event.aggregate_revision),
        eventType: event.event_type,
        fromState: event.from_state,
        toState: event.to_state,
        actorOrServiceIdentity: event.actor_or_service_identity,
        assertionJti: event.assertion_jti,
        reasonCode: event.reason_code,
        requestDigest: event.request_digest,
        createdAt: Number(event.created_at),
      },
      changeReceipt: {
        changeId: receipt.change_id,
        requestDigest: receipt.request_digest,
        eventId: receipt.event_id,
        result: storedResult,
        createdAt: Number(receipt.created_at),
      },
    };
    const acceptanceReceiptDigest = await sha256Canonical(receiptPayload);
    return {
      found: true,
      valid: true,
      ...receiptPayload,
      acceptanceReceiptDigest,
    };
  }

  getTenant(tenantId) {
    if (typeof tenantId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tenantId)) {
      throw Object.assign(new Error("Tenant Registry tenant lookup rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }
    return this.ctx.storage.sql.exec(
      "SELECT tenant_id, environment, lifecycle_state, tenant_revision, created_at, updated_at, " +
      "last_change_id, provisioning_attestation_id, provisioning_evidence_digest, " +
      "policy_version, namespace_binding_digest FROM tenant_registry_tenants " +
      "WHERE tenant_id = ? AND environment = ?",
      tenantId,
      this.env.TENANT_REGISTRY_ENVIRONMENT,
    ).toArray()[0] ?? null;
  }

  getAuditEvents(tenantId) {
    if (typeof tenantId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tenantId)) {
      throw Object.assign(new Error("Tenant Registry audit lookup rejected."), {
        code: "TENANT_REGISTRY_REQUEST_REJECTED",
      });
    }
    return this.ctx.storage.sql.exec(
      "SELECT event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
      "event_type, from_state, to_state, catalog_revision, tenant_revision, " +
      "actor_or_service_identity, assertion_jti, reason_code, request_digest, policy_version, created_at " +
      "FROM tenant_registry_events WHERE tenant_id = ? AND environment = ? ORDER BY aggregate_revision",
      tenantId,
      this.env.TENANT_REGISTRY_ENVIRONMENT,
    ).toArray();
  }

}
