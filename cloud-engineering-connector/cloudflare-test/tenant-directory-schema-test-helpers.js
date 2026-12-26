export function rewindRegistryTerminalAckV21(sql) {
  for (const name of [
    "tenant_directory_registry_terminal_ack_receipts_no_update",
    "tenant_directory_registry_terminal_ack_receipts_no_delete",
    "tenant_directory_registry_terminal_ack_receipts_no_replace",
    "tenant_directory_registry_terminal_ack_receipts_insert_guard",
  ]) {
    sql.exec("DROP TRIGGER IF EXISTS " + name);
  }
  sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_terminal_ack_receipts");
  sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=21");
}


export function rewindRegistryScopeLifecycleV20(sql) {
  const eventsPresent = sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_scope_lock_events'",
  ).toArray().length === 1;
  const activePresent = sql.exec(
    "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_active_operation_scope_locks'",
  ).toArray().length === 1;
  if (eventsPresent && Number(sql.exec(
    "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_scope_lock_events WHERE event_type='RELEASED'",
  ).one().count) > 0) {
    throw new Error("Cannot rewind v20 scope lifecycle after a release; v19 has no representation for released history.");
  }
  if (activePresent) {
    const activeRows = sql.exec(
      "SELECT tenant_id,environment,operation_type,scheduler_namespace,operation_id,acquired_at " +
      "FROM tenant_directory_registry_active_operation_scope_locks",
    ).toArray();
    for (const row of activeRows) {
      const legacy = sql.exec(
        "SELECT operation_id FROM tenant_directory_registry_operation_scope_locks " +
        "WHERE tenant_id=? AND operation_type=? AND scheduler_namespace=?",
        row.tenant_id, row.operation_type, row.scheduler_namespace,
      ).toArray()[0];
      if (!legacy) {
        sql.exec(
          "INSERT INTO tenant_directory_registry_operation_scope_locks(" +
          "tenant_id,environment,operation_type,scheduler_namespace,operation_id,accepted_at) VALUES(?,?,?,?,?,?)",
          row.tenant_id, row.environment, row.operation_type, row.scheduler_namespace,
          row.operation_id, row.acquired_at,
        );
      }
    }
  }
  for (const trigger of [
    "tenant_directory_registry_operation_scope_lock_events_no_update",
    "tenant_directory_registry_operation_scope_lock_events_no_delete",
    "tenant_directory_registry_operation_scope_lock_events_no_replace",
    "tenant_directory_registry_operation_scope_lock_events_insert_guard",
    "tenant_directory_registry_active_operation_scope_locks_no_update",
    "tenant_directory_registry_active_operation_scope_locks_no_replace",
    "tenant_directory_registry_active_operation_scope_locks_insert_guard",
    "tenant_directory_registry_active_operation_scope_locks_delete_guard",
  ]) {
    sql.exec("DROP TRIGGER IF EXISTS " + trigger);
  }
  sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_active_operation_scope_locks");
  sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_operation_scope_lock_events");
  sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=20");
}
