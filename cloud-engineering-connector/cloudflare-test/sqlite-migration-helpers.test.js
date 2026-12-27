import { describe, expect, it } from "vitest";
import { applyIndexMigration, applyNullableUniqueColumnMigration } from "../sqlite-migration-helpers.js";

function makeStorage() {
  const state = {
    columns: new Set(["id"]),
    migrations: new Set(),
    indexStatements: [],
    transactionCount: 0,
    alterCount: 0,
    migrationInsertCount: 0,
  };
  const sql = {
    exec(statement, ...params) {
      if (statement.startsWith("SELECT version FROM ")) {
        return { toArray: () => state.migrations.has(params[0]) ? [{ version: params[0] }] : [] };
      }
      if (statement.startsWith("PRAGMA table_info(")) {
        return { toArray: () => [...state.columns].map(name => ({ name })) };
      }
      if (statement.startsWith("ALTER TABLE ")) {
        const match = statement.match(/^ALTER TABLE [A-Za-z_][A-Za-z0-9_]* ADD COLUMN ([A-Za-z_][A-Za-z0-9_]*) TEXT$/);
        if (!match) throw new Error("Unexpected ALTER TABLE statement.");
        state.columns.add(match[1]);
        state.alterCount += 1;
        return { toArray: () => [] };
      }
      if (statement.startsWith("CREATE UNIQUE INDEX ") || statement.startsWith("CREATE INDEX ")) {
        state.indexStatements.push(statement);
        return { toArray: () => [] };
      }
      if (statement.startsWith("INSERT INTO ")) {
        state.migrations.add(params[0]);
        state.migrationInsertCount += 1;
        return { toArray: () => [] };
      }
      throw new Error("Unexpected SQL statement: " + statement);
    },
  };
  return {
    state,
    ctx: {
      storage: {
        sql,
        transactionSync(callback) {
          state.transactionCount += 1;
          return callback();
        },
      },
    },
  };
}

describe("applyIndexMigration", () => {
  it("applies the declared index and schema version in one transaction, exactly once", () => {
    const { ctx, state } = makeStorage();
    const definition = {
      migrationTable: "orchestrator_schema_migrations",
      version: 10,
      statement: "CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_scope_executor_created ON orchestrator_tasks(tenant_id, project_id, executor_id, created_at)",
      description: "Index bounded candidate backfill by tenant, project, executor and stable task order",
    };

    applyIndexMigration(ctx, definition);
    applyIndexMigration(ctx, definition);

    expect(state.indexStatements).toEqual([definition.statement]);
    expect(state.migrationInsertCount).toBe(1);
    expect(state.migrations.has(10)).toBe(true);
    expect(state.transactionCount).toBe(2);
  });

  it("rejects a non-index statement before opening a transaction", () => {
    const { ctx, state } = makeStorage();
    expect(() => applyIndexMigration(ctx, {
      migrationTable: "orchestrator_schema_migrations",
      version: 10,
      statement: "DROP TABLE orchestrator_tasks",
      description: "Invalid migration",
    })).toThrow("Invalid idempotent index migration definition");
    expect(state.transactionCount).toBe(0);
  });
});

describe("applyNullableUniqueColumnMigration", () => {
  it("adds the nullable identity and unique index atomically, recording the version once", () => {
    const { ctx, state } = makeStorage();
    const definition = {
      migrationTable: "tenant_directory_schema_migrations",
      version: 5,
      table: "tenant_directory_execution_start_reservations",
      column: "claim_operation_id",
      index: "tenant_directory_start_claim_operation_unique",
      indexColumns: ["tenant_id", "project_id", "claim_operation_id"],
      description: null,
    };

    applyNullableUniqueColumnMigration(ctx, definition);
    applyNullableUniqueColumnMigration(ctx, definition);

    expect(state.columns.has("claim_operation_id")).toBe(true);
    expect(state.alterCount).toBe(1);
    expect(state.indexStatements).toHaveLength(2);
    expect(state.indexStatements[0]).toContain("WHERE claim_operation_id IS NOT NULL");
    expect(state.migrationInsertCount).toBe(1);
    expect(state.transactionCount).toBe(2);
  });

  it("preserves migration descriptions for ledgers that require an audit description", () => {
    const { ctx, state } = makeStorage();
    applyNullableUniqueColumnMigration(ctx, {
      migrationTable: "orchestrator_schema_migrations",
      version: 18,
      table: "orchestrator_execution_start_receipts",
      column: "claim_operation_id",
      index: "orchestrator_execution_start_claim_operation_unique",
      indexColumns: ["tenant_id", "project_id", "claim_operation_id"],
      description: "Bind Start Permit receipts to a caller-signed Claim Operation ID.",
    });
    expect(state.migrationInsertCount).toBe(1);
    expect(state.migrations.has(18)).toBe(true);
  });

  it("rejects dynamic SQL identifiers before opening a transaction", () => {
    const { ctx, state } = makeStorage();
    expect(() => applyNullableUniqueColumnMigration(ctx, {
      migrationTable: "tenant_directory_schema_migrations; DROP TABLE tenant_memberships",
      version: 5,
      table: "tenant_directory_execution_start_reservations",
      column: "claim_operation_id",
      index: "tenant_directory_start_claim_operation_unique",
      indexColumns: ["tenant_id", "project_id", "claim_operation_id"],
    })).toThrow("static SQL identifier");
    expect(state.transactionCount).toBe(0);
  });
});
