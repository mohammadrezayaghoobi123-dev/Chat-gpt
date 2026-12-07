import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as entrypoint from "../index.js";
import { evaluateTenantRegistryIntegrity, inspectTenantRegistrySchemaObjects } from "../tenant-registry.js";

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
      schemaVersion: 1,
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
      schemaVersion: 1,
      missingTables: [],
      missingTriggers: [],
      invalidTriggers: [],
    });
  });
});

describe("TenantRegistry hostile schema inspection", () => {
  const validObjects = [
    { type: "table", name: "tenant_registry_schema_migrations", sql: "CREATE TABLE tenant_registry_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)" },
    { type: "table", name: "tenant_registry_metadata", sql: "CREATE TABLE tenant_registry_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)" },
    { type: "table", name: "tenant_registry_tenants", sql: "CREATE TABLE tenant_registry_tenants (tenant_id TEXT PRIMARY KEY)" },
    { type: "table", name: "tenant_registry_events", sql: "CREATE TABLE tenant_registry_events (event_id TEXT PRIMARY KEY)" },
    { type: "table", name: "tenant_registry_assertion_jtis", sql: "CREATE TABLE tenant_registry_assertion_jtis (jti TEXT PRIMARY KEY)" },
    { type: "trigger", name: "tenant_registry_events_no_update", sql: "CREATE TRIGGER tenant_registry_events_no_update BEFORE UPDATE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END" },
    { type: "trigger", name: "tenant_registry_events_no_delete", sql: "CREATE TRIGGER tenant_registry_events_no_delete BEFORE DELETE ON tenant_registry_events BEGIN SELECT RAISE(ABORT, 'tenant registry events are append-only'); END" },
    { type: "trigger", name: "tenant_registry_events_no_replace", sql: "CREATE TRIGGER tenant_registry_events_no_replace BEFORE INSERT ON tenant_registry_events WHEN EXISTS(SELECT 1 FROM tenant_registry_events WHERE event_id = NEW.event_id OR (aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id AND aggregate_revision = NEW.aggregate_revision)) BEGIN SELECT RAISE(ABORT, 'tenant registry event replacement is forbidden'); END" },
    { type: "trigger", name: "tenant_registry_events_sequence_guard", sql: "CREATE TRIGGER tenant_registry_events_sequence_guard BEFORE INSERT ON tenant_registry_events WHEN NEW.aggregate_revision != COALESCE((SELECT MAX(aggregate_revision) + 1 FROM tenant_registry_events WHERE aggregate_type = NEW.aggregate_type AND aggregate_id = NEW.aggregate_id), 1) BEGIN SELECT RAISE(ABORT, 'tenant registry event sequence is not contiguous'); END" },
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
    const reformatted = validObjects.map(object => object.type === "trigger"
      ? { ...object, sql: object.sql.replaceAll(" ", "  \n  ") }
      : object);

    expect(inspectTenantRegistrySchemaObjects(reformatted)).toEqual({
      missingTables: [],
      missingTriggers: [],
      invalidTriggers: [],
    });
  });

  it("rejects a missing table and a missing sequence guard", () => {
    const incomplete = validObjects.filter(object =>
      object.name !== "tenant_registry_tenants" &&
      object.name !== "tenant_registry_events_sequence_guard"
    );
    expect(inspectTenantRegistrySchemaObjects(incomplete)).toEqual({
      missingTables: ["tenant_registry_tenants"],
      missingTriggers: ["tenant_registry_events_sequence_guard"],
      invalidTriggers: [],
    });
  });
});

describe("TenantRegistry fail-closed Durable Object corruption handling", () => {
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
