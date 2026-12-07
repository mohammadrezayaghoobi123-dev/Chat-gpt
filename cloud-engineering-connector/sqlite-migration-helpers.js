const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function sqlIdentifier(value, field) {
  if (typeof value !== "string" || !SQL_IDENTIFIER.test(value)) {
    throw new TypeError(field + " must be a static SQL identifier.");
  }
  return value;
}

export function applyIndexMigration(ctx, {
  migrationTable,
  version,
  statement,
  description,
}) {
  const migrationTableName = sqlIdentifier(migrationTable, "migrationTable");
  const indexMatch = typeof statement === "string" &&
    statement.match(/^CREATE INDEX IF NOT EXISTS ([A-Za-z_][A-Za-z0-9_]*) ON /);
  if (!Number.isSafeInteger(version) || version < 1 || !indexMatch ||
      statement.includes(";") || typeof description !== "string" || description.length < 1) {
    throw new TypeError("Invalid idempotent index migration definition.");
  }

  const sql = ctx.storage.sql;
  ctx.storage.transactionSync(() => {
    const applied = sql.exec(
      "SELECT version FROM " + migrationTableName + " WHERE version=?",
      version,
    ).toArray()[0];
    if (applied) return;
    sql.exec(statement);
    sql.exec(
      "INSERT INTO " + migrationTableName + "(version, applied_at, description) VALUES(?, ?, ?)",
      version,
      Date.now(),
      description,
    );
  });
}

export function applyNullableUniqueColumnMigration(ctx, {
  migrationTable,
  version,
  table,
  column,
  index,
  indexColumns,
  description = null,
}) {
  const migrationTableName = sqlIdentifier(migrationTable, "migrationTable");
  const tableName = sqlIdentifier(table, "table");
  const columnName = sqlIdentifier(column, "column");
  const indexName = sqlIdentifier(index, "index");
  if (!Number.isSafeInteger(version) || version < 1 ||
      !Array.isArray(indexColumns) || indexColumns.length < 1 ||
      indexColumns.some(name => typeof name !== "string" || !SQL_IDENTIFIER.test(name)) ||
      !indexColumns.includes(columnName) ||
      (description !== null && (typeof description !== "string" || description.length < 1))) {
    throw new TypeError("Invalid nullable unique-column migration definition.");
  }

  const sql = ctx.storage.sql;
  ctx.storage.transactionSync(() => {
    const applied = sql.exec(
      "SELECT version FROM " + migrationTableName + " WHERE version=?",
      version,
    ).toArray()[0];
    const columns = new Set(
      sql.exec("PRAGMA table_info(" + tableName + ")").toArray().map(row => row.name),
    );
    if (!columns.has(columnName)) {
      sql.exec("ALTER TABLE " + tableName + " ADD COLUMN " + columnName + " TEXT");
    }
    sql.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS " + indexName + " ON " + tableName +
      "(" + indexColumns.join(", ") + ") WHERE " + columnName + " IS NOT NULL",
    );
    if (!applied) {
      if (description === null) {
        sql.exec(
          "INSERT INTO " + migrationTableName + "(version, applied_at) VALUES(?, ?)",
          version,
          Date.now(),
        );
      } else {
        sql.exec(
          "INSERT INTO " + migrationTableName + "(version, applied_at, description) VALUES(?, ?, ?)",
          version,
          Date.now(),
          description,
        );
      }
    }
  });
}
