import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function directoryFor(tenantId) {
  return env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
}

async function schemaState(stub) {
  return runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const version = Number(sql.exec(
      "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
    ).one().version ?? 0);
    const outboxColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_outbox)",
    ).toArray().map(row => row.name);
    const claimEvents = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_claim_events'",
    ).one().count);
    return { version, outboxColumns, claimEvents };
  });
}

describe("TenantDirectory schema v15 reconciliation", () => {
  it("upgrades the PR #618 v14 shape to v15 and remains restart-safe", async () => {
    const stub = await directoryFor("tenant-v15-618-shape");
    const before = await schemaState(stub);
    expect(before.version).toBe(14);

    await runInDurableObject(stub, instance => instance.ensureSchema());
    const afterFirstBoot = await schemaState(stub);
    expect(afterFirstBoot.version).toBe(15);
    expect(afterFirstBoot.outboxColumns).toEqual(expect.arrayContaining([
      "claim_request_id",
      "claim_request_digest",
      "claim_assertion_jti",
      "claim_principal",
    ]));
    expect(afterFirstBoot.claimEvents).toBe(1);

    await runInDurableObject(stub, instance => instance.ensureSchema());
    const afterRestart = await schemaState(stub);
    expect(afterRestart).toEqual(afterFirstBoot);
  });

  it("normalizes the PR #631 v14 shape without inventing claim provenance", async () => {
    const stub = await directoryFor("tenant-v15-631-shape");
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      // Reconstruct the materially different PR #631 v14 schema contract:
      // request digest and assertion JTI exist on the outbox, while the
      // principal column and dedicated append-only claim-event table do not.
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_outbox_update_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_insert_guard");
      sql.exec("DROP TABLE tenant_directory_registry_operation_claim_events");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_principal");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_request_digest TEXT");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox ADD COLUMN claim_assertion_jti TEXT");
      sql.exec(
        "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_request_unique " +
        "ON tenant_directory_registry_operation_outbox(tenant_id, claim_request_id) WHERE claim_request_id IS NOT NULL",
      );
      sql.exec(
        "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_jti_unique " +
        "ON tenant_directory_registry_operation_outbox(claim_assertion_jti) WHERE claim_assertion_jti IS NOT NULL",
      );
      sql.exec(
        "CREATE TRIGGER tenant_directory_registry_operation_outbox_update_guard " +
        "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
      );
    });

    await runInDurableObject(stub, instance => instance.ensureSchema());
    const normalized = await schemaState(stub);
    expect(normalized.version).toBe(15);
    expect(normalized.outboxColumns).toEqual(expect.arrayContaining([
      "claim_request_id",
      "claim_request_digest",
      "claim_assertion_jti",
      "claim_principal",
    ]));
    expect(normalized.claimEvents).toBe(1);
  });
});
