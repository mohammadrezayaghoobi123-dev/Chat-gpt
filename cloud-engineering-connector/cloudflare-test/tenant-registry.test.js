import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as entrypoint from "../index.js";
import { evaluateTenantRegistryIntegrity, inspectTenantRegistrySchemaObjects, validateLedgerTerminalReceiptForPermitAdmission } from "../tenant-registry.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createTenantRegistryAssertion } from "../identity/tenant-registry-assertion.js";
import { createRegistryAdmissionReservationAssertion } from "../identity/registry-admission-reservation-assertion.js";


const registryAssertionKeys = { registryA: "c".repeat(64) };
const registryAssertionPolicy = { activeKid: "registryA", verifyOnlyUntil: {} };
const registryMutationNow = Date.now();

function registryRegistrationTarget(changeId, policyVersion = "policy-v1", namespaceBindingDigest = "d".repeat(64)) {
  return {
    changeId,
    lifecycleState: "pending",
    policyVersion,
    namespaceBindingDigest,
  };
}

async function makeRegistryRegistrationAssertion(tenantId, target, nowMs = registryMutationNow) {
  return createTenantRegistryAssertion(registryAssertionKeys, "registryA", {
    subject: "tenant-registry-provisioner",
    operation: "registerTenant",
    environment: "staging",
    tenantId,
    target,
    nowMs,
  });
}

describe("TenantRegistry Worker entrypoint", () => {
  it("exports the Durable Object class", () => {
    expect(typeof entrypoint.TenantRegistry).toBe("function");
  });
});

describe("TenantRegistry durable foundation", () => {
  it("initializes its isolated schema and keeps dispatch disabled by default", async () => {
    const namespace = env.TENANT_REGISTRY;
    const registry = namespace.get(namespace.idFromName("staging"));
    const health = await registry.getHealth();

    expect(health).toEqual({
      ready: true,
      environment: "staging",
      schemaVersion: 5,
      tenantCount: 0,
      dispatchEnabled: false,
    });
  });
});

describe("TenantRegistry SQLite integrity", () => {
  it("reports all required SQLite integrity guards as present", async () => {
    const registry = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("staging"));
    const integrity = await registry.inspectIntegrity();

    expect(integrity).toEqual({
      ready: true,
      environment: "staging",
      schemaVersion: 5,
      missingTables: [],
      missingTriggers: [],
      invalidTriggers: [],
    });
  });
});

describe("TenantRegistry SQLite v4-to-v5 migration", () => {
  it("preserves v4 history and backfills every legacy admission as a locked unknown operation", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("tenant-registry-v4-upgrade"));
    const initialHealth = await stub.getHealth();
    expect(initialHealth).toMatchObject({ ready: true, dispatchEnabled: false });

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      for (const name of [
        "tenant_registry_operation_scope_locks_no_update",
        "tenant_registry_operation_scope_locks_no_replace",
        "tenant_registry_operation_scope_locks_admission_guard",
        "tenant_registry_operation_scope_locks_release_guard",
      ]) {
        sql.exec("DROP TRIGGER IF EXISTS " + name);
      }
      sql.exec("DROP TABLE IF EXISTS tenant_registry_operation_scope_locks");

      for (const name of [
        "tenant_registry_permit_admissions_no_update",
        "tenant_registry_permit_admissions_no_delete",
        "tenant_registry_permit_admissions_no_replace",
      ]) {
        sql.exec("DROP TRIGGER IF EXISTS " + name);
      }
      sql.exec("DROP INDEX IF EXISTS tenant_registry_permit_admissions_by_scope");
      sql.exec("DROP TABLE tenant_registry_permit_admissions");

      const migrationTriggers = sql.exec(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' " +
        "AND name GLOB 'tenant_registry_schema_migrations_*' ORDER BY name",
      ).toArray();
      for (const trigger of migrationTriggers) {
        sql.exec("DROP TRIGGER " + trigger.name);
      }
      sql.exec("DELETE FROM tenant_registry_schema_migrations WHERE version = 5");
      for (const trigger of migrationTriggers) sql.exec(trigger.sql);
      sql.exec(
        "CREATE TABLE tenant_registry_permit_admissions (" +
        "tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_id TEXT NOT NULL, " +
        "attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8), " +
        "permit_jti TEXT NOT NULL UNIQUE, request_digest TEXT NOT NULL, " +
        "tenant_revision INTEGER NOT NULL CHECK(tenant_revision > 0), " +
        "pause_epoch INTEGER NOT NULL CHECK(pause_epoch >= 0), policy_version TEXT NOT NULL, " +
        "permit_key_policy_revision INTEGER NOT NULL CHECK(permit_key_policy_revision > 0), " +
        "event_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, " +
        "operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, scheduled_window TEXT NOT NULL, " +
        "PRIMARY KEY(tenant_id, operation_id))",
      );
      sql.exec(
        "CREATE TRIGGER tenant_registry_permit_admissions_no_update BEFORE UPDATE ON tenant_registry_permit_admissions " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry permit admissions are append-only'); END",
      );
      sql.exec(
        "CREATE TRIGGER tenant_registry_permit_admissions_no_delete BEFORE DELETE ON tenant_registry_permit_admissions " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry permit admissions are append-only'); END",
      );
      sql.exec(
        "CREATE TRIGGER tenant_registry_permit_admissions_no_replace BEFORE INSERT ON tenant_registry_permit_admissions " +
        "WHEN EXISTS(SELECT 1 FROM tenant_registry_permit_admissions WHERE tenant_id = NEW.tenant_id AND operation_id = NEW.operation_id OR permit_jti = NEW.permit_jti) " +
        "BEGIN SELECT RAISE(ABORT, 'tenant registry permit admission replacement is forbidden'); END",
      );
      sql.exec(
        "CREATE UNIQUE INDEX tenant_registry_permit_admissions_by_scope " +
        "ON tenant_registry_permit_admissions(tenant_id, operation_type, scheduler_namespace)",
      );
      sql.exec(
        "INSERT INTO tenant_registry_permit_admissions(" +
        "tenant_id, environment, operation_id, operation_type, scheduler_namespace, scheduled_window, " +
        "attempt_number, permit_jti, request_digest, tenant_revision, pause_epoch, policy_version, " +
        "permit_key_policy_revision, event_id, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "tenant-v4-legacy",
        "staging",
        "op-" + "a".repeat(64),
        "execution_start",
        "scheduler-default",
        "window-legacy",
        1,
        "esp-v4-legacy",
        "d".repeat(64),
        1,
        0,
        "policy-v1",
        1,
        "event-v4-legacy",
        123456,
      );
      expect(Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_schema_migrations WHERE version=4",
      ).one().count)).toBe(1);
      expect(Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_schema_migrations WHERE version=5",
      ).one().count)).toBe(0);
    });

    await runInDurableObject(stub, instance => instance.ensureSchema());

    const upgradedHealth = await stub.getHealth();
    expect(upgradedHealth).toMatchObject({
      ready: true,
      environment: "staging",
      schemaVersion: 5,
      dispatchEnabled: false,
    });
    const upgraded = await runInDurableObject(stub, instance => ({
      migrations: instance.ctx.storage.sql.exec(
        "SELECT version FROM tenant_registry_schema_migrations ORDER BY version",
      ).toArray().map(row => Number(row.version)),
      admission: instance.ctx.storage.sql.exec(
        "SELECT task_id, project_id FROM tenant_registry_permit_admissions WHERE tenant_id = ?",
        "tenant-v4-legacy",
      ).one(),
      lock: instance.ctx.storage.sql.exec(
        "SELECT tenant_id, environment, operation_type, scheduler_namespace, operation_id " +
        "FROM tenant_registry_operation_scope_locks WHERE tenant_id = ?",
        "tenant-v4-legacy",
      ).one(),
      legacyIndex: instance.ctx.storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='tenant_registry_permit_admissions_by_scope'",
      ).toArray(),
    }));
    expect(upgraded.migrations).toEqual([1, 2, 3, 4, 5]);
    expect(upgraded.admission).toEqual({
      task_id: "legacy_unknown",
      project_id: "legacy_unknown",
    });
    expect(upgraded.lock).toEqual({
      tenant_id: "tenant-v4-legacy",
      environment: "staging",
      operation_type: "execution_start",
      scheduler_namespace: "scheduler-default",
      operation_id: "op-" + "a".repeat(64),
    });
    expect(upgraded.legacyIndex).toEqual([]);
  });
});

describe("TenantRegistry hostile schema inspection", () => {
  const validObjects = [
    { type: "table", name: "tenant_registry_schema_migrations", sql: "CREATE TABLE tenant_registry_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)" },
    { type: "table", name: "tenant_registry_metadata", sql: "CREATE TABLE tenant_registry_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)" },
    { type: "table", name: "tenant_registry_tenants", sql: "CREATE TABLE tenant_registry_tenants (tenant_id TEXT PRIMARY KEY)" },
    { type: "table", name: "tenant_registry_events", sql: "CREATE TABLE tenant_registry_events (event_id TEXT PRIMARY KEY)" },
    { type: "table", name: "tenant_registry_assertion_jtis", sql: "CREATE TABLE tenant_registry_assertion_jtis (jti TEXT PRIMARY KEY)" },
    { type: "table", name: "tenant_registry_change_receipts", sql: "CREATE TABLE tenant_registry_change_receipts (change_id TEXT PRIMARY KEY)" },
    { type: "table", name: "tenant_registry_permit_admissions", sql: "CREATE TABLE tenant_registry_permit_admissions (tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_id TEXT NOT NULL, attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 8), permit_jti TEXT NOT NULL UNIQUE, request_digest TEXT NOT NULL, tenant_revision INTEGER NOT NULL CHECK(tenant_revision > 0), pause_epoch INTEGER NOT NULL CHECK(pause_epoch >= 0), policy_version TEXT NOT NULL, permit_key_policy_revision INTEGER NOT NULL CHECK(permit_key_policy_revision > 0), event_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, PRIMARY KEY(tenant_id, operation_id), operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, scheduled_window TEXT NOT NULL, task_id TEXT NOT NULL, project_id TEXT NOT NULL)" },
    { type: "table", name: "tenant_registry_operation_scope_locks", sql: "CREATE TABLE tenant_registry_operation_scope_locks (tenant_id TEXT NOT NULL, environment TEXT NOT NULL, operation_type TEXT NOT NULL, scheduler_namespace TEXT NOT NULL, operation_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(tenant_id, operation_type, scheduler_namespace), UNIQUE(tenant_id, operation_id))" },
    { type: "trigger", name: "tenant_registry_events_no_update", sql: "CREATE TRIGGER tenant_registry_events_no_update BEFORE UPDATE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END" },
    { type: "trigger", name: "tenant_registry_events_no_delete", sql: "CREATE TRIGGER tenant_registry_events_no_delete BEFORE DELETE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END" },
    { type: "trigger", name: "tenant_registry_events_no_replace", sql: "CREATE TRIGGER tenant_registry_events_no_replace BEFORE INSERT ON tenant_registry_events WHEN EXISTS(SELECT 1 FROM tenant_registry_events WHERE event_id = NEW.event_id OR (aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id AND aggregate_revision = NEW.aggregate_revision)) BEGIN SELECT RAISE(ABORT, 'tenant registry event replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_events_sequence_guard", sql: "CREATE TRIGGER tenant_registry_events_sequence_guard BEFORE INSERT ON tenant_registry_events WHEN NEW.aggregate_revision != COALESCE((SELECT MAX(aggregate_revision) + 1 FROM tenant_registry_events WHERE aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id), 1) BEGIN SELECT RAISE(ABORT, 'tenant registry event sequence is not contiguous'); END" },
    { type: "trigger", name: "tenant_registry_assertion_jtis_no_update", sql: "CREATE TRIGGER tenant_registry_assertion_jtis_no_update BEFORE UPDATE ON tenant_registry_assertion_jtis BEGIN SELECT RAISE(ABORT, 'tenant registry assertion JTIs are append-only'); END" },
    { type: "trigger", name: "tenant_registry_assertion_jtis_no_delete", sql: "CREATE TRIGGER tenant_registry_assertion_jtis_no_delete BEFORE DELETE ON tenant_registry_assertion_jtis BEGIN SELECT RAISE(ABORT, 'tenant registry assertion JTIs are append-only'); END" },
    { type: "trigger", name: "tenant_registry_assertion_jtis_no_replace", sql: "CREATE TRIGGER tenant_registry_assertion_jtis_no_replace BEFORE INSERT ON tenant_registry_assertion_jtis WHEN EXISTS(SELECT 1 FROM tenant_registry_assertion_jtis WHERE jti = NEW.jti) BEGIN SELECT RAISE(ABORT, 'tenant registry assertion JTI replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_change_receipts_no_update", sql: "CREATE TRIGGER tenant_registry_change_receipts_no_update BEFORE UPDATE ON tenant_registry_change_receipts BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END" },
    { type: "trigger", name: "tenant_registry_change_receipts_no_delete", sql: "CREATE TRIGGER tenant_registry_change_receipts_no_delete BEFORE DELETE ON tenant_registry_change_receipts BEGIN SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END" },
    { type: "trigger", name: "tenant_registry_change_receipts_no_replace", sql: "CREATE TRIGGER tenant_registry_change_receipts_no_replace BEFORE INSERT ON tenant_registry_change_receipts WHEN EXISTS(SELECT 1 FROM tenant_registry_change_receipts WHERE change_id = NEW.change_id) BEGIN SELECT RAISE(ABORT, 'tenant registry change receipt replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_schema_migrations_no_update", sql: "CREATE TRIGGER tenant_registry_schema_migrations_no_update BEFORE UPDATE ON tenant_registry_schema_migrations BEGIN SELECT RAISE(ABORT, 'tenant registry migrations are append-only'); END" },
    { type: "trigger", name: "tenant_registry_schema_migrations_no_delete", sql: "CREATE TRIGGER tenant_registry_schema_migrations_no_delete BEFORE DELETE ON tenant_registry_schema_migrations BEGIN SELECT RAISE(ABORT, 'tenant registry migrations are append-only'); END" },
    { type: "trigger", name: "tenant_registry_schema_migrations_no_replace", sql: "CREATE TRIGGER tenant_registry_schema_migrations_no_replace BEFORE INSERT ON tenant_registry_schema_migrations WHEN EXISTS(SELECT 1 FROM tenant_registry_schema_migrations WHERE version = NEW.version) BEGIN SELECT RAISE(ABORT, 'tenant registry migration replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_permit_admissions_no_update", sql: "CREATE TRIGGER tenant_registry_permit_admissions_no_update BEFORE UPDATE ON tenant_registry_permit_admissions BEGIN SELECT RAISE(ABORT, 'tenant registry permit admissions are append-only'); END" },
    { type: "trigger", name: "tenant_registry_permit_admissions_no_delete", sql: "CREATE TRIGGER tenant_registry_permit_admissions_no_delete BEFORE DELETE ON tenant_registry_permit_admissions BEGIN SELECT RAISE(ABORT, 'tenant registry permit admissions are append-only'); END" },
    { type: "trigger", name: "tenant_registry_permit_admissions_no_replace", sql: "CREATE TRIGGER tenant_registry_permit_admissions_no_replace BEFORE INSERT ON tenant_registry_permit_admissions WHEN EXISTS(SELECT 1 FROM tenant_registry_permit_admissions WHERE (tenant_id = NEW.tenant_id AND operation_id = NEW.operation_id) OR permit_jti = NEW.permit_jti) BEGIN SELECT RAISE(ABORT, 'tenant registry permit admission replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_operation_scope_locks_no_update", sql: "CREATE TRIGGER tenant_registry_operation_scope_locks_no_update BEFORE UPDATE ON tenant_registry_operation_scope_locks BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope locks are immutable'); END" },
    { type: "trigger", name: "tenant_registry_operation_scope_locks_no_replace", sql: "CREATE TRIGGER tenant_registry_operation_scope_locks_no_replace BEFORE INSERT ON tenant_registry_operation_scope_locks WHEN EXISTS(SELECT 1 FROM tenant_registry_operation_scope_locks WHERE (tenant_id = NEW.tenant_id AND operation_type = NEW.operation_type AND scheduler_namespace = NEW.scheduler_namespace) OR (tenant_id = NEW.tenant_id AND operation_id = NEW.operation_id)) BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope lock replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_operation_scope_locks_admission_guard", sql: "CREATE TRIGGER tenant_registry_operation_scope_locks_admission_guard BEFORE INSERT ON tenant_registry_operation_scope_locks WHEN NOT EXISTS(SELECT 1 FROM tenant_registry_permit_admissions WHERE tenant_id = NEW.tenant_id AND environment = NEW.environment AND operation_id = NEW.operation_id AND operation_type = NEW.operation_type AND scheduler_namespace = NEW.scheduler_namespace) BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope lock requires an admission root'); END" },
    { type: "trigger", name: "tenant_registry_operation_scope_locks_release_guard", sql: "CREATE TRIGGER tenant_registry_operation_scope_locks_release_guard BEFORE DELETE ON tenant_registry_operation_scope_locks WHEN NOT EXISTS(SELECT 1 FROM tenant_registry_events e JOIN tenant_registry_change_receipts r ON r.event_id = e.event_id WHERE e.event_type = 'tenant.permit.admission.resolved' AND e.aggregate_type = 'permit_admission' AND e.aggregate_id = (OLD.tenant_id || ':' || OLD.operation_id) AND e.aggregate_revision = 2 AND e.tenant_id = OLD.tenant_id AND e.environment = OLD.environment AND e.to_state = 'COMPLETED' AND e.request_digest = (SELECT request_digest FROM tenant_registry_permit_admissions WHERE tenant_id = OLD.tenant_id AND operation_id = OLD.operation_id) AND r.change_id = ('pr-' || substr(OLD.operation_id, 4)) AND r.tenant_id = OLD.tenant_id AND length(r.request_digest) = 64 AND r.request_digest NOT GLOB '*[^0-9a-f]*') BEGIN SELECT RAISE(ABORT, 'tenant registry operation scope lock requires an authoritative completion receipt'); END" },
  ];

  it("accepts only exact append-only and sequence-guard trigger definitions", () => {
    expect(inspectTenantRegistrySchemaObjects(validObjects)).toEqual({
      missingTables: [],
      missingTriggers: [],
      invalidTriggers: [],
    });
  });

  it("rejects a same-name trigger weakened with a conditional bypass", () => {
    const weakened = validObjects.map(object => object.name === "tenant_registry_events_no_update"
      ? { ...object, sql: object.sql.replace("BEFORE UPDATE ON", "BEFORE UPDATE ON") .replace("BEGIN SELECT", "WHEN NEW.event_id = '' BEGIN SELECT") }
      : object);

    expect(inspectTenantRegistrySchemaObjects(weakened).invalidTriggers).toEqual([
      "tenant_registry_events_no_update",
    ]);
  });

  it("accepts semantically identical trigger SQL with different whitespace", () => {
    const reformatted = validObjects.map(object => object.type === "trigger" || object.type === "index"
      ? { ...object, sql: object.sql.replaceAll(" ", "  \n  ") }
      : object);

    expect(inspectTenantRegistrySchemaObjects(reformatted)).toEqual({
      missingTables: [],
      missingTriggers: [],
      invalidTriggers: [],
    });
  });

  it("rejects a weakened operation-scope release guard", () => {
    const weakened = validObjects.map(object => object.name === "tenant_registry_operation_scope_locks_release_guard"
      ? { ...object, sql: object.sql.replace("AND e.to_state = 'COMPLETED'", "AND e.to_state = 'RESERVED'") }
      : object);
    expect(inspectTenantRegistrySchemaObjects(weakened).invalidTriggers).toEqual([
      "tenant_registry_operation_scope_locks_release_guard",
    ]);
  });

  it("requires append-only guards for JTI, change receipts, and migration history", () => {
    const incomplete = validObjects.filter(object =>
      object.name !== "tenant_registry_assertion_jtis_no_delete" &&
      object.name !== "tenant_registry_change_receipts_no_update" &&
      object.name !== "tenant_registry_permit_admissions_no_update" &&
      object.name !== "tenant_registry_permit_admissions_no_delete" &&
      object.name !== "tenant_registry_permit_admissions_no_replace" &&
      object.name !== "tenant_registry_operation_scope_locks_no_update" &&
      object.name !== "tenant_registry_operation_scope_locks_no_replace" &&
      object.name !== "tenant_registry_operation_scope_locks_admission_guard" &&
      object.name !== "tenant_registry_operation_scope_locks_release_guard"
    );
    expect(inspectTenantRegistrySchemaObjects(incomplete).missingTriggers).toEqual([
      "tenant_registry_assertion_jtis_no_delete",
      "tenant_registry_change_receipts_no_update",
      "tenant_registry_permit_admissions_no_update",
      "tenant_registry_permit_admissions_no_delete",
      "tenant_registry_permit_admissions_no_replace",
      "tenant_registry_operation_scope_locks_no_update",
      "tenant_registry_operation_scope_locks_no_replace",
      "tenant_registry_operation_scope_locks_admission_guard",
      "tenant_registry_operation_scope_locks_release_guard",
    ]);
  });

  it("rejects a missing table and a missing sequence guard", () => {
    const incomplete = validObjects.filter(object =>
      object.name !== "tenant_registry_tenants" &&
      object.name !== "tenant_registry_permit_admissions" &&
      object.name !== "tenant_registry_operation_scope_locks" &&
      object.name !== "tenant_registry_operation_scope_locks_release_guard" &&
      object.name !== "tenant_registry_events_sequence_guard"
    );
    expect(inspectTenantRegistrySchemaObjects(incomplete)).toEqual({
      missingTables: [
        "tenant_registry_tenants",
        "tenant_registry_permit_admissions",
        "tenant_registry_operation_scope_locks",
      ],
      missingTriggers: [
        "tenant_registry_events_sequence_guard",
        "tenant_registry_operation_scope_locks_release_guard",
      ],
      invalidTriggers: [],
    });
  });
});

describe("TenantRegistry fail-closed Durable Object corruption handling", () => {
  it("reports not-ready health when the scope-release receipt guard is missing", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("corrupt-scope-release-runtime"));
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_operation_scope_locks_release_guard");
      const integrity = instance.inspectIntegrity();
      expect(integrity.ready).toBe(false);
      expect(integrity.missingTriggers).toContain("tenant_registry_operation_scope_locks_release_guard");
      expect(instance.getHealth()).toMatchObject({
        ready: false,
        tenantCount: null,
        dispatchEnabled: false,
      });
    });
  });

  it("reports not-ready health without querying missing schema objects", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("corrupt-schema-runtime"));
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TABLE tenant_registry_metadata");
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_events_no_update");

      const integrity = instance.inspectIntegrity();
      expect(integrity.ready).toBe(false);
      expect(integrity.missingTables).toContain("tenant_registry_metadata");
      expect(integrity.missingTriggers).toContain("tenant_registry_events_no_update");

      expect(instance.getHealth()).toMatchObject({
        ready: false,
        tenantCount: null,
        dispatchEnabled: false,
      });
    });
  });
});

describe("TenantRegistry fail-closed integrity evaluation", () => {
  it("does not report readiness when a required table is missing", () => {
    const schemaObjects = {
      missingTables: ["tenant_registry_metadata"],
      missingTriggers: [],
      invalidTriggers: [],
    };

    expect(evaluateTenantRegistryIntegrity({
      schemaObjects,
      schemaVersion: null,
      environment: null,
      expectedEnvironment: "staging",
    })).toEqual({
      ready: false,
      environment: null,
      schemaVersion: null,
      ...schemaObjects,
    });
  });

  it("rejects unsupported schema versions and environment substitution", () => {
    const schemaObjects = {
      missingTables: [],
      missingTriggers: [],
      invalidTriggers: [],
    };

    expect(evaluateTenantRegistryIntegrity({
      schemaObjects,
      schemaVersion: 2,
      environment: "staging",
      expectedEnvironment: "staging",
    }).ready).toBe(false);

    expect(evaluateTenantRegistryIntegrity({
      schemaObjects,
      schemaVersion: 1,
      environment: "production",
      expectedEnvironment: "staging",
    }).ready).toBe(false);
  });
});

describe("TenantRegistry atomic enrollment and audit", () => {
  it("atomically registers a pending tenant, consumes its assertion, and appends one event", async () => {
    const namespace = env.TENANT_REGISTRY;
    const stub = namespace.get(namespace.idFromName("tenant-register-atomic"));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
    });

    const target = registryRegistrationTarget("change-register-001");
    const assertion = await makeRegistryRegistrationAssertion("tenant-register-001", target);
    const input = {
      tenantId: "tenant-register-001",
      changeId: target.changeId,
      policyVersion: target.policyVersion,
      namespaceBindingDigest: target.namespaceBindingDigest,
      assertion,
    };
    const first = await stub.registerTenant(input);
    const exactReplay = await stub.registerTenant(input);
    const secondAssertion = await makeRegistryRegistrationAssertion("tenant-register-001", target);
    const semanticReplay = await stub.registerTenant({ ...input, assertion: secondAssertion });

    expect(first).toEqual({
      tenantId: "tenant-register-001",
      environment: "staging",
      lifecycleState: "pending",
      tenantRevision: 1,
      catalogRevision: 1,
      eventId: expect.any(String),
      replayed: false,
    });
    expect(exactReplay).toEqual({ ...first, replayed: true });
    expect(semanticReplay).toEqual({ ...first, replayed: true });
    expect(await stub.getHealth()).toMatchObject({ tenantCount: 1, ready: true });
    expect(await stub.getTenant("tenant-register-001")).toMatchObject({
      tenant_id: "tenant-register-001",
      lifecycle_state: "pending",
      tenant_revision: 1,
    });
    const events = await stub.getAuditEvents("tenant-register-001");
    expect(events).toHaveLength(1);
    const assertionJti = events[0].assertion_jti;

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(() => sql.exec(
        "UPDATE tenant_registry_assertion_jtis SET result_json = '{}' WHERE jti = ?",
        assertionJti,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_registry_assertion_jtis WHERE jti = ?",
        assertionJti,
      )).toThrow();
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO tenant_registry_assertion_jtis " +
        "SELECT * FROM tenant_registry_assertion_jtis WHERE jti = ?",
        assertionJti,
      )).toThrow();
      expect(() => sql.exec(
        "UPDATE tenant_registry_change_receipts SET result_json = '{}' WHERE change_id = ?",
        target.changeId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_registry_change_receipts WHERE change_id = ?",
        target.changeId,
      )).toThrow();
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO tenant_registry_change_receipts " +
        "SELECT * FROM tenant_registry_change_receipts WHERE change_id = ?",
        target.changeId,
      )).toThrow();
    });
    expect(await stub.getHealth()).toMatchObject({ tenantCount: 1, ready: true });
    expect(await stub.getAuditEvents("tenant-register-001")).toHaveLength(1);
  });

  it("rejects a changed payload reusing a prior changeId without partial state", async () => {
    const namespace = env.TENANT_REGISTRY;
    const stub = namespace.get(namespace.idFromName("tenant-register-conflict"));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
    });

    const firstTarget = registryRegistrationTarget("change-register-conflict");
    const firstAssertion = await makeRegistryRegistrationAssertion("tenant-register-conflict", firstTarget);
    await stub.registerTenant({
      tenantId: "tenant-register-conflict",
      changeId: firstTarget.changeId,
      policyVersion: firstTarget.policyVersion,
      namespaceBindingDigest: firstTarget.namespaceBindingDigest,
      assertion: firstAssertion,
    });

    const changedTarget = registryRegistrationTarget("change-register-conflict", "policy-v2");
    const changedAssertion = await makeRegistryRegistrationAssertion("tenant-register-conflict", changedTarget);
    const conflictCode = await runInDurableObject(stub, async instance => {
      try {
        await instance.registerTenant({
          tenantId: "tenant-register-conflict",
          changeId: changedTarget.changeId,
          policyVersion: changedTarget.policyVersion,
          namespaceBindingDigest: changedTarget.namespaceBindingDigest,
          assertion: changedAssertion,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(conflictCode).toBe("TENANT_REGISTRY_CHANGE_CONFLICT");

    expect(await stub.getHealth()).toMatchObject({ tenantCount: 1, ready: true });
    expect(await stub.getAuditEvents("tenant-register-conflict")).toHaveLength(1);
  });

  it("rolls back JTI, tenant, event, and change receipt together when audit append fails", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("tenant-register-atomic-rollback"));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
      instance.ctx.storage.sql.exec(
        "INSERT INTO tenant_registry_events(" +
        "event_id, aggregate_type, aggregate_id, aggregate_revision, tenant_id, environment, " +
        "event_type, from_state, to_state, catalog_revision, tenant_revision, " +
        "actor_or_service_identity, assertion_jti, reason_code, request_digest, policy_version, created_at) " +
        "VALUES('seed-event', 'tenant', 'tenant-register-rollback', 1, 'tenant-register-rollback', " +
        "'staging', 'test.seed', NULL, 'pending', 0, 1, 'test-seed', NULL, 'test_seed', ?, 'policy-v1', ?)",
        "e".repeat(64),
        Date.now(),
      );
    });

    const target = registryRegistrationTarget("change-register-rollback");
    const assertion = await makeRegistryRegistrationAssertion("tenant-register-rollback", target);
    const failure = await runInDurableObject(stub, async instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
      try {
        await instance.registerTenant({
          tenantId: "tenant-register-rollback",
          changeId: target.changeId,
          policyVersion: target.policyVersion,
          namespaceBindingDigest: target.namespaceBindingDigest,
          assertion,
        });
        return null;
      } catch (error) {
        return error.message;
      }
    });
    expect(failure).toMatch(/sequence is not contiguous/);

    const counts = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        tenants: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_tenants").one().count),
        jtis: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_assertion_jtis").one().count),
        receipts: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_change_receipts").one().count),
        events: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_events").one().count),
      };
    });
    expect(counts).toEqual({ tenants: 0, jtis: 0, receipts: 0, events: 1 });
  });

  it("enforces the 500-tenant catalog bound without partial admission", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("tenant-register-capacity"));
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
      instance.ctx.storage.transactionSync(() => {
        for (let index = 0; index < 500; index += 1) {
          const tenantId = "tenant-capacity-" + String(index).padStart(3, "0");
          sql.exec(
            "INSERT INTO tenant_registry_tenants(" +
            "tenant_id, environment, lifecycle_state, tenant_revision, created_at, updated_at, " +
            "last_change_id, provisioning_attestation_id, provisioning_evidence_digest, " +
            "policy_version, namespace_binding_digest) VALUES(?, 'staging', 'pending', 1, ?, ?, ?, NULL, NULL, 'policy-v1', ?)",
            tenantId,
            registryMutationNow,
            registryMutationNow,
            "seed-change-" + String(index).padStart(3, "0"),
            "f".repeat(64),
          );
        }
        sql.exec(
          "UPDATE tenant_registry_metadata SET value = '500' WHERE key = 'catalog_revision'",
        );
      });
    });

    const target = registryRegistrationTarget("change-register-501");
    const assertion = await makeRegistryRegistrationAssertion("tenant-capacity-501", target);
    const rejectionCode = await runInDurableObject(stub, async instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
      try {
        await instance.registerTenant({
          tenantId: "tenant-capacity-501",
          changeId: target.changeId,
          policyVersion: target.policyVersion,
          namespaceBindingDigest: target.namespaceBindingDigest,
          assertion,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(rejectionCode).toBe("TENANT_REGISTRY_CATALOG_CAPACITY");

    const counts = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        tenants: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_tenants").one().count),
        jtis: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_assertion_jtis").one().count),
        receipts: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_change_receipts").one().count),
        events: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_registry_events").one().count),
      };
    });
    expect(counts).toEqual({ tenants: 500, jtis: 0, receipts: 0, events: 0 });
  });

  it("fails closed when the dedicated Registry assertion key policy is absent", async () => {
    const namespace = env.TENANT_REGISTRY;
    const stub = namespace.get(namespace.idFromName("tenant-register-no-key-policy"));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = "";
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = "";
    });
    const target = registryRegistrationTarget("change-register-no-policy");
    const assertion = await makeRegistryRegistrationAssertion("tenant-register-no-policy", target);

    const rejectionCode = await runInDurableObject(stub, async instance => {
      try {
        await instance.registerTenant({
          tenantId: "tenant-register-no-policy",
          changeId: target.changeId,
          policyVersion: target.policyVersion,
          namespaceBindingDigest: target.namespaceBindingDigest,
          assertion,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(rejectionCode).toBe("TENANT_REGISTRY_ASSERTION_REJECTED");
    expect(await stub.getHealth()).toMatchObject({ tenantCount: 0, ready: true });
  });

  it("uses the Durable Object clock and rejects an expired signed assertion", async () => {
    const namespace = env.TENANT_REGISTRY;
    const stub = namespace.get(namespace.idFromName("tenant-register-expired-assertion"));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(registryAssertionKeys);
      instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(registryAssertionPolicy);
    });
    const target = registryRegistrationTarget("change-register-expired");
    const expiredAssertion = await makeRegistryRegistrationAssertion(
      "tenant-register-expired",
      target,
      Date.now() - 120_000,
    );

    const rejectionCode = await runInDurableObject(stub, async instance => {
      try {
        await instance.registerTenant({
          tenantId: "tenant-register-expired",
          changeId: target.changeId,
          policyVersion: target.policyVersion,
          namespaceBindingDigest: target.namespaceBindingDigest,
          assertion: expiredAssertion,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(rejectionCode).toBe("TENANT_REGISTRY_ASSERTION_REJECTED");
    expect(await stub.getHealth()).toMatchObject({ tenantCount: 0, ready: true });
  });
});


describe("TenantRegistry Ledger terminal receipt contract", () => {
  async function sha256Text(value) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function makeReceiptFixture(receiptVersion) {
    const tenantId = "tenant-receipt-v3";
    const root = {
      tenant_id: tenantId,
      environment: "staging",
      operation_id: "op-" + "f".repeat(64),
      operation_type: "execution_start",
      scheduler_namespace: "scheduler-1",
      scheduled_window: "window-1",
      project_id: "project-1",
      task_id: "task-1",
      attempt_number: 1,
      request_digest: "a".repeat(64),
    };
    const reservedAt = Date.now();
    const claimLeaseUntil = reservedAt + 120_000;
    const linkage = {
      admissionId: "admission-1",
      attemptNumber: 1,
      claimAssertionJti: "claim-jti-1",
      claimGeneration: 1,
      claimLeaseUntil,
      claimPrincipal: "orchestrator-ledger",
      claimRequestId: "claim-1",
      environment: "staging",
      linkageVersion: 1,
      operationId: root.operation_id,
      outboxId: "outbox-1",
      projectId: root.project_id,
      registryAcceptanceReceiptDigest: "b".repeat(64),
      registryOperationDigest: root.request_digest,
      taskId: root.task_id,
      tenantId,
    };
    const registryLinkageDigest = await sha256Canonical(linkage);
    const nowSeconds = Math.floor(reservedAt / 1000);
    const claims = {
      v: 1,
      iss: "platform-admission-directory-signer",
      aud: "tenant-directory",
      sub: "service:platform-admission-directory-signer",
      operation: "reserveRegistryAdmission",
      admissionId: linkage.admissionId,
      attemptNumber: linkage.attemptNumber,
      claimAssertionJti: linkage.claimAssertionJti,
      claimGeneration: linkage.claimGeneration,
      claimLeaseUntil: linkage.claimLeaseUntil,
      claimPrincipal: linkage.claimPrincipal,
      claimRequestId: linkage.claimRequestId,
      environment: linkage.environment,
      operationId: linkage.operationId,
      outboxId: linkage.outboxId,
      projectId: linkage.projectId,
      registryAcceptanceReceiptDigest: linkage.registryAcceptanceReceiptDigest,
      registryLinkageDigest,
      registryOperationDigest: linkage.registryOperationDigest,
      taskId: linkage.taskId,
      tenantId: linkage.tenantId,
      jti: "reservation-jti-1",
      iat: nowSeconds,
      exp: nowSeconds + 20,
    };
    const keyId = "registry-key-1";
    const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const exportedPublicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const exportedPrivateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
    const publicJwk = {
      kty: "OKP", crv: "Ed25519", x: exportedPublicJwk.x, ext: true, key_ops: ["verify"],
    };
    const privateJwk = {
      kty: "OKP", crv: "Ed25519", x: exportedPrivateJwk.x, d: exportedPrivateJwk.d,
      ext: true, key_ops: ["sign"],
    };
    const publicKeys = {
      [keyId]: { kty: "OKP", crv: "Ed25519", x: publicJwk.x, ext: true, key_ops: ["verify"] },
    };
    const reservationKeyStatus = { [keyId]: { status: "active" } };
    const reservationAssertion = await createRegistryAdmissionReservationAssertion(privateJwk, keyId, claims);
    const proof = {
      ...linkage,
      registryLinkageDigest,
      reservationAssertion,
      reservationAssertionDigest: await sha256Text(reservationAssertion),
      reservationAssertionJti: claims.jti,
      reservationKeyId: keyId,
      reservedAt,
    };
    const receipt = {
      found: true,
      valid: true,
      receiptVersion,
      taskId: root.task_id,
      tenantId,
      projectId: root.project_id,
      state: "RUNNING",
      version: 1,
      updatedAt: 100,
      admissionId: proof.admissionId,
      admissionJti: "admission-jti-1",
      taskDigest: "d".repeat(64),
      grantDigest: "e".repeat(64),
      completionReview: null,
      registryAdmissionProof: receiptVersion === 3 ? proof : null,
    };
    const payload = {
      receiptVersion,
      taskId: receipt.taskId,
      tenantId: receipt.tenantId,
      projectId: receipt.projectId,
      state: receipt.state,
      version: receipt.version,
      updatedAt: receipt.updatedAt,
      admissionId: receipt.admissionId,
      admissionJti: receipt.admissionJti,
      taskDigest: receipt.taskDigest,
      grantDigest: receipt.grantDigest,
      completionReview: receipt.completionReview,
    };
    if (receiptVersion === 3) payload.registryAdmissionProof = proof;
    receipt.receiptDigest = await sha256Canonical(payload);
    return { receipt, root, tenantId, proof, reservationPublicKeys: publicKeys, reservationKeyStatus };
  }

  it("rejects a legacy Task-level v2 receipt at the Registry permit-admission boundary", async () => {
    const fixture = await makeReceiptFixture(2);
    expect(fixture.receipt.registryAdmissionProof).toBeNull();
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      fixture.receipt, fixture.root, fixture.tenantId,
    )).toBe(false);
  });

  it("accepts a v3 receipt only when the historical Registry proof is bound to the permit root", async () => {
    const fixture = await makeReceiptFixture(3);
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      fixture.receipt, fixture.root, fixture.tenantId, {
        reservationPublicKeys: fixture.reservationPublicKeys,
        reservationKeyStatus: fixture.reservationKeyStatus,
      },
    )).toBe(true);
  });

  it("rejects a v3 proof whose operation identity differs from the immutable permit root", async () => {
    const fixture = await makeReceiptFixture(3);
    const substituted = { ...fixture.proof, operationId: "op-" + "0".repeat(64) };
    const receipt = { ...fixture.receipt, registryAdmissionProof: substituted };
    const payload = {
      receiptVersion: 3,
      taskId: receipt.taskId,
      tenantId: receipt.tenantId,
      projectId: receipt.projectId,
      state: receipt.state,
      version: receipt.version,
      updatedAt: receipt.updatedAt,
      admissionId: receipt.admissionId,
      admissionJti: receipt.admissionJti,
      taskDigest: receipt.taskDigest,
      grantDigest: receipt.grantDigest,
      completionReview: receipt.completionReview,
      registryAdmissionProof: substituted,
    };
    receipt.receiptDigest = await sha256Canonical(payload);
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      receipt, fixture.root, fixture.tenantId, {
        reservationPublicKeys: fixture.reservationPublicKeys,
        reservationKeyStatus: fixture.reservationKeyStatus,
      },
    )).toBe(false);
  });

  it("rejects a v3 proof whose raw reservation assertion digest is substituted", async () => {
    const fixture = await makeReceiptFixture(3);
    const substituted = {
      ...fixture.proof,
      reservationAssertionDigest: "9".repeat(64),
    };
    const receipt = { ...fixture.receipt, registryAdmissionProof: substituted };
    const payload = {
      receiptVersion: 3,
      taskId: receipt.taskId,
      tenantId: receipt.tenantId,
      projectId: receipt.projectId,
      state: receipt.state,
      version: receipt.version,
      updatedAt: receipt.updatedAt,
      admissionId: receipt.admissionId,
      admissionJti: receipt.admissionJti,
      taskDigest: receipt.taskDigest,
      grantDigest: receipt.grantDigest,
      completionReview: receipt.completionReview,
      registryAdmissionProof: substituted,
    };
    receipt.receiptDigest = await sha256Canonical(payload);
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      receipt, fixture.root, fixture.tenantId, {
        reservationPublicKeys: fixture.reservationPublicKeys,
        reservationKeyStatus: fixture.reservationKeyStatus,
      },
    )).toBe(false);
  });

  it("rejects a v2 receipt that attempts to carry a Registry proof outside its versioned contract", async () => {
    const fixture = await makeReceiptFixture(2);
    const receipt = { ...fixture.receipt, registryAdmissionProof: fixture.proof };
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      receipt, fixture.root, fixture.tenantId,
    )).toBe(false);
  });
  it("rejects a v3 receipt with a tampered signed assertion even when both public digests are recomputed", async () => {
    const fixture = await makeReceiptFixture(3);
    const originalAssertion = fixture.proof.reservationAssertion;
    const assertionParts = originalAssertion.split(".");
    expect(assertionParts).toHaveLength(4);
    const encodedSignature = assertionParts[3].replace(/-/g, "+").replace(/_/g, "/");
    const paddedSignature = encodedSignature.padEnd(Math.ceil(encodedSignature.length / 4) * 4, "=");
    const signatureBytes = Uint8Array.from(atob(paddedSignature), character => character.charCodeAt(0));
    expect(signatureBytes).toHaveLength(64);
    signatureBytes[0] ^= 0x01;
    const tamperedSignature = btoa(String.fromCharCode(...signatureBytes))
      .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
    const substituted = {
      ...fixture.proof,
      reservationAssertion: [...assertionParts.slice(0, 3), tamperedSignature].join("."),
    };
    substituted.reservationAssertionDigest = await sha256Text(substituted.reservationAssertion);
    const receipt = { ...fixture.receipt, registryAdmissionProof: substituted };
    const payload = {
      receiptVersion: 3,
      taskId: receipt.taskId,
      tenantId: receipt.tenantId,
      projectId: receipt.projectId,
      state: receipt.state,
      version: receipt.version,
      updatedAt: receipt.updatedAt,
      admissionId: receipt.admissionId,
      admissionJti: receipt.admissionJti,
      taskDigest: receipt.taskDigest,
      grantDigest: receipt.grantDigest,
      completionReview: receipt.completionReview,
      registryAdmissionProof: substituted,
    };
    receipt.receiptDigest = await sha256Canonical(payload);
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      receipt, fixture.root, fixture.tenantId, {
        reservationPublicKeys: fixture.reservationPublicKeys,
        reservationKeyStatus: fixture.reservationKeyStatus,
      },
    )).toBe(false);
  });

  it("rejects a v3 receipt when the reservation verification key set is unavailable", async () => {
    const fixture = await makeReceiptFixture(3);
    expect(await validateLedgerTerminalReceiptForPermitAdmission(
      fixture.receipt, fixture.root, fixture.tenantId,
    )).toBe(false);
  });

});
