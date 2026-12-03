import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const PROBE_LIMIT = 32;
const INDEX_NAME = "orchestrator_execution_leases_by_scope_expiry_task";
const PROBE_SQL =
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

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE orchestrator_tasks (
      task_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      state TEXT NOT NULL,
      task_json TEXT NOT NULL CHECK(json_valid(task_json))
    );
    CREATE TABLE orchestrator_execution_leases (
      task_id TEXT PRIMARY KEY,
      worker_id TEXT,
      lease_generation INTEGER NOT NULL,
      lease_until INTEGER NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT NOT NULL
    );
    CREATE INDEX ${INDEX_NAME}
      ON orchestrator_execution_leases(
        tenant_id, project_id, lease_until, task_id, worker_id, lease_generation
      )
      WHERE worker_id IS NOT NULL;
  `);
  return db;
}

function insertPair(db, { taskId, executorId, workerId, generation = 1, leaseUntil = 900 }) {
  db.prepare("INSERT INTO orchestrator_tasks VALUES (?, 'tenant-a', 'project-a', 'RUNNING', ?)").run(
    taskId, JSON.stringify({ executorId }),
  );
  db.prepare("INSERT INTO orchestrator_execution_leases VALUES (?, ?, ?, ?, 'tenant-a', 'project-a')").run(
    taskId, workerId, generation, leaseUntil,
  );
}

function probe(db, {
  workerId = "worker-a",
  now = 1_000,
  evidence = null,
} = {}) {
  const result = db.prepare(PROBE_SQL).get(
    "tenant-a", "project-a", now, PROBE_LIMIT + 1,
    "tenant-a", "project-a", workerId, evidence ? 1 : 0,
    evidence?.taskId ?? "", evidence?.priorGeneration ?? -1,
    evidence?.previousOwnerId ?? "", PROBE_LIMIT,
  );
  return Number(result.blocked) === 1;
}

test("reconciliation probe uses the partial scope/expiry index and a bounded range", () => {
  const db = database();
  try {
    insertPair(db, { taskId: "task-a", executorId: "worker-a", workerId: "worker-b" });
    const plan = db.prepare("EXPLAIN QUERY PLAN " + PROBE_SQL).all(
      "tenant-a", "project-a", 1_000, PROBE_LIMIT + 1,
      "tenant-a", "project-a", "worker-a", 0, "", -1, "", PROBE_LIMIT,
    );
    const details = plan.map(row => row.detail);
    assert.ok(
      details.some(detail => detail.includes("SEARCH lease USING") && detail.includes(INDEX_NAME)),
      "the expired-Lease CTE must use the dedicated partial index",
    );
    assert.ok(
      details.some(detail => detail.includes("SEARCH task") && detail.includes("PRIMARY KEY")),
      "the Task join must be a primary-key lookup",
    );
    assert.equal(probe(db), true);
  } finally {
    db.close();
  }
});

test("reconciliation evidence suppresses only the exact expired Lease generation and owner", () => {
  const db = database();
  try {
    insertPair(db, { taskId: "task-a", executorId: "worker-a", workerId: "worker-b", generation: 7 });
    assert.equal(probe(db, {
      evidence: { taskId: "task-a", priorGeneration: 7, previousOwnerId: "worker-b" },
    }), false);
    assert.equal(probe(db, {
      evidence: { taskId: "task-a", priorGeneration: 6, previousOwnerId: "worker-b" },
    }), true);
  } finally {
    db.close();
  }
});

test("more than 32 expired Leases fail closed without scanning an unbounded set", () => {
  const db = database();
  try {
    const insertTask = db.prepare(
      "INSERT INTO orchestrator_tasks VALUES (?, 'tenant-a', 'project-a', 'RUNNING', ?)",
    );
    const insertLease = db.prepare(
      "INSERT INTO orchestrator_execution_leases VALUES (?, 'worker-b', 1, 900, 'tenant-a', 'project-a')",
    );
    db.exec("BEGIN");
    for (let i = 0; i < 10_000; i += 1) {
      const taskId = "task-" + String(i).padStart(5, "0");
      insertTask.run(taskId, JSON.stringify({ executorId: "another-worker" }));
      insertLease.run(taskId);
    }
    db.exec("COMMIT");
    assert.equal(probe(db), true, "overflow must conservatively require reconciliation");
    const boundedRows = db.prepare(
      "SELECT task_id FROM orchestrator_execution_leases " +
      "WHERE tenant_id = ? AND project_id = ? AND worker_id IS NOT NULL AND lease_until <= ? " +
      "ORDER BY lease_until, task_id LIMIT ?",
    ).all("tenant-a", "project-a", 1_000, PROBE_LIMIT + 1);
    assert.equal(boundedRows.length, PROBE_LIMIT + 1);
  } finally {
    db.close();
  }
});

test("a small expired-Lease set with no matching assigned Task does not block unrelated work", () => {
  const db = database();
  try {
    insertPair(db, { taskId: "task-other", executorId: "another-worker", workerId: "worker-b" });
    assert.equal(probe(db), false);
  } finally {
    db.close();
  }
});
