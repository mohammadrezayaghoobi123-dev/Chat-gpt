export function rewindRegistryTerminalAckV21(sql) {
  for (const name of [
    "tenant_directory_registry_terminal_ack_receipts_no_update",
    "tenant_directory_registry_terminal_ack_receipts_no_delete",
    "tenant_directory_registry_terminal_ack_receipts_no_replace",
    "tenant_directory_registry_terminal_ack_receipts_insert_guard",
    "tenant_directory_registry_operation_scope_locks_no_delete",
    "tenant_directory_registry_admission_reservations_outbox_fence",
  ]) {
    sql.exec("DROP TRIGGER IF EXISTS " + name);
  }
  sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_terminal_ack_receipts");
  sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=21");
}


export function rewindRegistryScopeLifecycleV20(sql) {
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
