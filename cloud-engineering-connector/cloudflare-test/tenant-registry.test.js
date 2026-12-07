import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import * as entrypoint from "../index.js";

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
    });
  });
});
