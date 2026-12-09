import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.SECURITY_GATE_LEDGER.get(env.SECURITY_GATE_LEDGER.idFromName(name));
}

describe("SecurityGateLedger isolated SQLite authority", () => {
  it("initializes a versioned schema and reports readiness", async () => {
    const ledger = ledgerFor("security-gate-schema-v1");
    await expect(ledger.ping()).resolves.toEqual({ ok: true, schemaVersion: 1 });
  });

  it("owns only Security Gate tables and does not reuse business-ledger tables", async () => {
    const ledger = ledgerFor("security-gate-isolation");
    await runInDurableObject(ledger, async instance => {
      expect(instance.constructor.name).toBe("SecurityGateLedger");
      const tables = new Set(instance.ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map(row => row.name));
      expect(tables.has("security_gate_schema_migrations")).toBe(true);
      expect(tables.has("security_gate_requests")).toBe(true);
      expect(tables.has("security_gate_outbox")).toBe(true);
      expect(instance.ctx.storage.sql
        .exec("SELECT version FROM security_gate_schema_migrations")
        .toArray()).toEqual([{ version: 1 }]);
      expect(tables.has("orchestrator_tasks")).toBe(false);
      expect(tables.has("orchestrator_outbox_events")).toBe(false);
    });
  });
});
