export const RECONCILIATION_LEASE_PROBE_LIMIT = 32;

export const RECONCILIATION_LEASE_PROBE_SQL =
  "WITH expired_leases AS (" +
    "SELECT task_id, worker_id, lease_generation FROM orchestrator_execution_leases " +
    "WHERE tenant_id = ? AND project_id = ? AND worker_id IS NOT NULL AND lease_until <= ? " +
    "ORDER BY lease_until, task_id LIMIT ?" +
  "), matching AS (" +
    "SELECT 1 FROM expired_leases AS lease " +
    "INNER JOIN orchestrator_tasks AS task ON task.task_id = lease.task_id " +
    "WHERE task.tenant_id = ? AND task.project_id = ? " +
    "AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
    "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? " +
    "AND (? = 0 OR lease.task_id != ? OR lease.lease_generation != ? OR lease.worker_id != ?) LIMIT 1" +
  ") SELECT CASE WHEN EXISTS (SELECT 1 FROM matching) THEN 1 " +
    "WHEN (SELECT COUNT(*) FROM expired_leases) > ? THEN 1 ELSE 0 END AS blocked";

export function isReconciliationBlocked(sql, {
  tenantId,
  projectId,
  workerId,
  now,
  evidence = null,
}) {
  const row = sql.exec(
    RECONCILIATION_LEASE_PROBE_SQL,
    tenantId,
    projectId,
    now,
    RECONCILIATION_LEASE_PROBE_LIMIT + 1,
    tenantId,
    projectId,
    workerId,
    evidence ? 1 : 0,
    evidence?.taskId ?? "",
    evidence?.priorGeneration ?? -1,
    evidence?.previousOwnerId ?? "",
    RECONCILIATION_LEASE_PROBE_LIMIT,
  ).toArray()[0];
  return Number(row?.blocked) === 1;
}
