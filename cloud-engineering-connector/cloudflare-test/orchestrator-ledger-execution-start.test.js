import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-execution-start";
const PROJECT_ID = "project-execution-start";
const WORKER_ID = "worker-execution-start";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function assertionJti(token) {
  const payload = token.split(".")[2];
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return JSON.parse(binary).jti;
}

async function makeTask(instance, taskId) {
  const now = Date.now();
  const task = {
    taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: WORKER_ID,
    agentRound: 0,
    commitSha: "a".repeat(40),
  };
  const created = await createTaskWithAdmission(instance, {
    task,
    idempotencyKey: "idempotency-" + taskId,
    inputHash: "b".repeat(64),
    now,
    workerKeySet: KEY_SET,
    provisionExecutionStart: true,
  });
  expect(created).toMatchObject({
    created: true,
    admissionReceipt: {
      taskId,
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      action: "task.create",
    },
  });
  return { task, created, now };
}

async function agentAssertion(operation, taskId, now, claimOperationId = "claim-" + taskId + "-" + now) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    ...(operation === "claimTask" ? { claimOperationId } : {}),
    nowMs: now,
  });
}

async function claim(instance, taskId, now, workerAssertion, leaseMs = 30_000,
  claimOperationId = "claim-" + taskId + "-" + now) {
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const result = await instance.claimTask({
      workerId: WORKER_ID,
      workerAssertion,
      claimOperationId,
      leaseMs,
      now,
      taskId,
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
    });
    return result;
  } finally {
    wallClock.mockRestore();
  }
}

function leaseRow(instance, taskId) {
  return instance.ctx.storage.sql.exec(
    "SELECT task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id, start_reservation_id, execution_permit_jti FROM orchestrator_execution_leases WHERE task_id = ?",
    taskId,
  ).toArray()[0] ?? null;
}

function startReceiptRows(instance, taskId) {
  return instance.ctx.storage.sql.exec(
    "SELECT start_reservation_id, permit_jti, task_id, tenant_id, project_id, principal_id, executor_id, lease_generation, request_digest, permit_digest, issued_at, expires_at, consumed_at, claim_operation_id FROM orchestrator_execution_start_receipts WHERE task_id = ? ORDER BY lease_generation",
    taskId,
  ).toArray();
}

async function revokeAdmissionMembership(receipt, now) {
  const adapters = createTenantDirectoryAdapters(env.TENANT_DIRECTORY, receipt.tenantId);
  const target = {
    principalId: receipt.principalId,
    expectedVersion: receipt.membershipVersion,
  };
  return adapters.provisioningStore.revokeMembership({
    assertion: await createTenantDirectoryAdminAssertion(KEY_SET, "test", {
      subject: "tenant-directory-provisioner",
      operation: "revokeMembership",
      tenantId: receipt.tenantId,
      projectId: null,
      nowMs: now,
      target,
    }),
    tenantId: receipt.tenantId,
    ...target,
    now,
  });
}

describe("OrchestratorLedger atomic execution-start reservation", () => {
  it("rejects immutable Task field drift from the original Admission snapshot before reserving execution", async () => {
    const ledger = ledgerFor("execution-start-admission-snapshot-drift");
    const taskId = "execution-start-admission-snapshot-drift-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const row = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const mutated = JSON.parse(row.task_json);
      mutated.commitSha = "c".repeat(40);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        JSON.stringify(mutated), taskId, TENANT_ID, PROJECT_ID,
      );

      const claimNow = Math.max(now + 1, Date.now());
      const claimOperationId = "claim-admission-snapshot-drift-" + taskId;
      const assertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const result = await claim(instance, taskId, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toHaveLength(0);
    });
  });

  it("rejects Executor reassignment drift before any Directory reservation or Lease write", async () => {
    const ledger = ledgerFor("execution-start-assignment-snapshot-drift");
    const taskId = "execution-start-assignment-snapshot-drift-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const row = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const mutated = JSON.parse(row.task_json);
      mutated.executorId = "attacker-worker";
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        JSON.stringify(mutated), taskId, TENANT_ID, PROJECT_ID,
      );

      const claimNow = Math.max(now + 1, Date.now());
      const claimOperationId = "claim-assignment-snapshot-drift-" + taskId;
      const assertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const result = await claim(instance, taskId, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toHaveLength(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id FROM orchestrator_execution_start_attempts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()).toHaveLength(0);
    });
  });

  it("blocks agent-round advancement and Lease operations when immutable Task fields drift", async () => {
    const ledger = ledgerFor("execution-start-mutation-snapshot-drift");
    const taskId = "execution-start-mutation-snapshot-drift-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const claimOperationId = "claim-mutation-snapshot-drift-" + taskId;
      const claimAssertion = await agentAssertion("claimTask", taskId, now + 1, claimOperationId);
      const claimed = await claim(instance, taskId, now + 1, claimAssertion, 30_000, claimOperationId);
      expect(claimed.claimed).toBe(true);

      const row = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const mutated = JSON.parse(row.task_json);
      mutated.executorId = "attacker-worker";
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        JSON.stringify(mutated), taskId, TENANT_ID, PROJECT_ID,
      );

      const operationNow = now + 2;
      const roundAssertion = await agentAssertion("advanceAgentRound", taskId, operationNow);
      const advanced = await instance.advanceAgentRound({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        expectedVersion: 1, expectedRound: 0, nextRound: 1,
        workerId: WORKER_ID, workerAssertion: roundAssertion,
        leaseGeneration: claimed.leaseGeneration, now: operationNow,
      });
      expect(advanced).toEqual({ advanced: false, reason: "LEDGER_INTEGRITY_ERROR" });

      const renewAssertion = await agentAssertion("renewLease", taskId, operationNow);
      const renewed = await instance.renewLease({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: renewAssertion,
        leaseGeneration: claimed.leaseGeneration, leaseMs: 30_000, now: operationNow,
      });
      expect(renewed).toEqual({ renewed: false, reason: "LEDGER_INTEGRITY_ERROR" });

      const releaseAssertion = await agentAssertion("releaseLease", taskId, operationNow);
      const released = await instance.releaseLease({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: releaseAssertion,
        leaseGeneration: claimed.leaseGeneration, now: operationNow,
      });
      expect(released).toEqual({ released: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID, lease_generation: claimed.leaseGeneration,
      });
    });
  });

  it("updates the indexed agentRound atomically and rejects JSON-only drift", async () => {
    const ledger = ledgerFor("execution-start-agent-round-index-update");
    const taskId = "execution-start-agent-round-index-update-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const claimNow = Math.max(now + 1, Date.now());
      const claimOperationId = "claim-agent-round-index-update-" + taskId;
      const claimAssertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const claimed = await claim(instance, taskId, claimNow, claimAssertion, 30_000, claimOperationId);
      expect(claimed.claimed).toBe(true);

      const roundNow = claimNow + 1;
      const roundAssertion = await agentAssertion("advanceAgentRound", taskId, roundNow);
      const advanced = await instance.advanceAgentRound({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        expectedVersion: 1, expectedRound: 0, nextRound: 1,
        workerId: WORKER_ID, workerAssertion: roundAssertion,
        leaseGeneration: claimed.leaseGeneration, now: roundNow,
      });
      expect(advanced).toMatchObject({ advanced: true, task: { agentRound: 1, version: 2 } });

      const taskRow = instance.ctx.storage.sql.exec(
        "SELECT task_json, agent_round FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      expect(taskRow.agent_round).toBe(1);

      const mutated = JSON.parse(taskRow.task_json);
      mutated.agentRound = 0;
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        JSON.stringify(mutated), taskId, TENANT_ID, PROJECT_ID,
      );

      const retryNow = roundNow + 1;
      const retryAssertion = await agentAssertion("advanceAgentRound", taskId, retryNow);
      const retry = await instance.advanceAgentRound({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        expectedVersion: 2, expectedRound: 1, nextRound: 2,
        workerId: WORKER_ID, workerAssertion: retryAssertion,
        leaseGeneration: claimed.leaseGeneration, now: retryNow,
      });
      expect(retry).toEqual({ advanced: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT agent_round FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0].agent_round).toBe(1);
    });
  });

  it("rejects Task agentRound drift from its independently persisted Ledger value", async () => {
    const ledger = ledgerFor("execution-start-agent-round-index-drift");
    const taskId = "execution-start-agent-round-index-drift-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.agentRound', 4) WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      );

      const claimNow = Math.max(now + 1, Date.now());
      const claimOperationId = "claim-agent-round-index-drift-" + taskId;
      const assertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const result = await claim(instance, taskId, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toHaveLength(0);
    });
  });


  it("schema v23 preserves only a missing legacy agentRound as zero and rejects explicit null", async () => {
    const ledger = ledgerFor("execution-start-agent-round-v23-null-migration");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const missingTask = {
        taskId: "legacy-agent-round-missing",
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        state: "SCHEDULED",
        version: 1,
        createdAt: 100,
        updatedAt: 100,
      };
      const nullTask = {
        ...missingTask,
        taskId: "legacy-agent-round-null",
        agentRound: null,
      };
      for (const [task, suffix] of [[missingTask, "missing"], [nullTask, "null"]]) {
        sql.exec(
          "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id, agent_round) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
          task.taskId, "legacy-agent-round-" + suffix, "a".repeat(64),
          task.state, task.version, JSON.stringify(task), task.createdAt,
          task.updatedAt, task.tenantId, task.projectId,
        );
      }

      sql.exec("ALTER TABLE orchestrator_tasks DROP COLUMN agent_round");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 23");
      instance.ensureSchema();

      const missingRound = sql.exec(
        "SELECT agent_round FROM orchestrator_tasks WHERE task_id = ?",
        missingTask.taskId,
      ).toArray()[0].agent_round;
      const nullRound = sql.exec(
        "SELECT agent_round FROM orchestrator_tasks WHERE task_id = ?",
        nullTask.taskId,
      ).toArray()[0].agent_round;
      expect(missingRound).toBe(0);
      expect(nullRound).toBe(-1);
    });
  });

  it("rejects explicit null agentRound when the independently persisted round is zero", async () => {
    const ledger = ledgerFor("execution-start-agent-round-explicit-null");
    const taskId = "execution-start-agent-round-explicit-null-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const row = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const mutated = JSON.parse(row.task_json);
      mutated.agentRound = null;
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        JSON.stringify(mutated), taskId, TENANT_ID, PROJECT_ID,
      );

      const claimNow = Math.max(now + 1, Date.now());
      const claimOperationId = "claim-agent-round-explicit-null-" + taskId;
      const assertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const result = await claim(instance, taskId, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toHaveLength(0);
    });
  });


  it("does not reserve a Lease for VERIFYING Tasks while artifact verification is unavailable", async () => {
    const ledger = ledgerFor("execution-start-verifying-unavailable");
    const taskId = "execution-start-verifying-unavailable-task";

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const row = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const task = JSON.parse(row.task_json);
      task.state = "VERIFYING";
      task.version += 1;
      task.updatedAt = now + 1;
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        task.state, task.version, JSON.stringify(task), task.updatedAt,
        taskId, TENANT_ID, PROJECT_ID,
      );

      const claimNow = Math.max(now + 2, Date.now());
      const claimOperationId = "claim-verifying-unavailable-" + taskId;
      const assertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const result = await claim(instance, taskId, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toEqual({ claimed: false, reason: "ARTIFACT_VERIFICATION_UNAVAILABLE" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toHaveLength(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT 1 FROM orchestrator_execution_start_attempts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()).toHaveLength(0);
    });
  });

  it("skips VERIFYING candidates during discovery so they cannot starve runnable Tasks", async () => {
    const ledger = ledgerFor("execution-start-discovery-skips-verifying");
    const verifyingTaskId = "a-verifying-discovery-task";
    const runnableTaskId = "z-runnable-discovery-task";

    await runInDurableObject(ledger, async instance => {
      const { now: verifyingNow } = await makeTask(instance, verifyingTaskId);
      const verifyingRow = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        verifyingTaskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const verifyingTask = JSON.parse(verifyingRow.task_json);
      verifyingTask.state = "VERIFYING";
      verifyingTask.version += 1;
      verifyingTask.updatedAt = verifyingNow + 1;
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        verifyingTask.state, verifyingTask.version, JSON.stringify(verifyingTask), verifyingTask.updatedAt,
        verifyingTaskId, TENANT_ID, PROJECT_ID,
      );

      const { now: runnableNow } = await makeTask(instance, runnableTaskId);
      const claimNow = Math.max(verifyingNow + 2, runnableNow + 2, Date.now());
      const claimOperationId = "claim-discovery-skips-verifying";
      const assertion = await agentAssertion("claimTask", null, claimNow, claimOperationId);
      const result = await claim(instance, undefined, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toMatchObject({
        claimed: true,
        task: { taskId: runnableTaskId },
      });
      expect(leaseRow(instance, verifyingTaskId)).toBeNull();
      expect(leaseRow(instance, runnableTaskId)).toMatchObject({ worker_id: WORKER_ID });
    });
  });

  it("filters stale VERIFYING candidates when a completed discovery cursor prevents backfill", async () => {
    const ledger = ledgerFor("execution-start-stale-verifying-candidate-complete-cursor");
    const verifyingTaskId = "a-stale-verifying-discovery-task";
    const runnableTaskId = "z-stale-runnable-discovery-task";

    await runInDurableObject(ledger, async instance => {
      const { now: verifyingNow } = await makeTask(instance, verifyingTaskId);
      const verifyingRow = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        verifyingTaskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const verifyingTask = JSON.parse(verifyingRow.task_json);
      verifyingTask.state = "VERIFYING";
      verifyingTask.version += 1;
      verifyingTask.updatedAt = verifyingNow + 1;
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        verifyingTask.state, verifyingTask.version, JSON.stringify(verifyingTask), verifyingTask.updatedAt,
        verifyingTaskId, TENANT_ID, PROJECT_ID,
      );

      const { now: runnableNow } = await makeTask(instance, runnableTaskId);
      const claimNow = Math.max(verifyingNow + 2, runnableNow + 2, Date.now());
      const cursorKey = JSON.stringify([WORKER_ID, TENANT_ID, PROJECT_ID]);
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_claim_scan_cursors (executor_id, last_created_at, last_task_id, scan_complete, updated_at, tenant_id, project_id) VALUES (?, ?, ?, 1, ?, ?, ?)",
        cursorKey, runnableNow, runnableTaskId, claimNow, TENANT_ID, PROJECT_ID,
      );

      expect(instance.ctx.storage.sql.exec(
        "SELECT task_id FROM orchestrator_claim_candidates WHERE task_id = ?",
        verifyingTaskId,
      ).toArray()).toHaveLength(1);

      const claimOperationId = "claim-stale-verifying-complete-cursor";
      const assertion = await agentAssertion("claimTask", null, claimNow, claimOperationId);
      const result = await claim(instance, undefined, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toMatchObject({
        claimed: true,
        task: { taskId: runnableTaskId },
      });
      // The discovery query must be safe even before the one-time migration
      // purges a stale row from a Durable Object created by an older schema.
      expect(instance.ctx.storage.sql.exec(
        "SELECT task_id FROM orchestrator_claim_candidates WHERE task_id = ?",
        verifyingTaskId,
      ).toArray()).toHaveLength(1);
      expect(leaseRow(instance, verifyingTaskId)).toBeNull();
      expect(leaseRow(instance, runnableTaskId)).toMatchObject({ worker_id: WORKER_ID });
    });
  });

  it("filters stale leased candidates when a completed discovery cursor prevents backfill", async () => {
    const ledger = ledgerFor("execution-start-stale-leased-candidate-complete-cursor");
    const staleTaskId = "a-stale-leased-discovery-task";
    const runnableTaskId = "z-runnable-after-stale-lease";

    await runInDurableObject(ledger, async instance => {
      const staleCreated = await makeTask(instance, staleTaskId);
      const staleClaimNow = staleCreated.now + 1;
      const staleClaimOperationId = "claim-stale-lease-owner";
      const staleAssertion = await agentAssertion("claimTask", staleTaskId, staleClaimNow, staleClaimOperationId);
      const staleClaim = await claim(instance, staleTaskId, staleClaimNow, staleAssertion, 300_000, staleClaimOperationId);
      expect(staleClaim).toMatchObject({ claimed: true, task: { taskId: staleTaskId } });
      expect(leaseRow(instance, staleTaskId)).toMatchObject({ worker_id: WORKER_ID });

      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_claim_candidates (task_id, executor_id, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?)",
        staleTaskId, WORKER_ID, staleCreated.now, TENANT_ID, PROJECT_ID,
      );
      const runnableCreated = await makeTask(instance, runnableTaskId);
      const claimNow = Math.max(runnableCreated.now + 2, Date.now());
      const cursorKey = JSON.stringify([WORKER_ID, TENANT_ID, PROJECT_ID]);
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_claim_scan_cursors (executor_id, last_created_at, last_task_id, scan_complete, updated_at, tenant_id, project_id) VALUES (?, ?, ?, 1, ?, ?, ?)",
        cursorKey, runnableCreated.now, runnableTaskId, claimNow, TENANT_ID, PROJECT_ID,
      );

      const claimOperationId = "claim-stale-leased-candidate-filter";
      const assertion = await agentAssertion("claimTask", null, claimNow, claimOperationId);
      const result = await claim(instance, undefined, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toMatchObject({ claimed: true, task: { taskId: runnableTaskId } });
      expect(instance.ctx.storage.sql.exec(
        "SELECT task_id FROM orchestrator_claim_candidates WHERE task_id = ?",
        staleTaskId,
      ).toArray()).toHaveLength(1);
      expect(leaseRow(instance, staleTaskId)).toMatchObject({ worker_id: WORKER_ID });
      expect(leaseRow(instance, runnableTaskId)).toMatchObject({ worker_id: WORKER_ID });
    });
  });

  it("filters stale candidates whose executor no longer matches the admitted Task assignment", async () => {
    const ledger = ledgerFor("execution-start-stale-executor-candidate-complete-cursor");
    const staleTaskId = "a-stale-other-executor-candidate";
    const runnableTaskId = "z-runnable-after-executor-mismatch";

    await runInDurableObject(ledger, async instance => {
      const staleNow = Date.now();
      const staleTask = {
        taskId: staleTaskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        state: "SCHEDULED",
        version: 1,
        createdAt: staleNow,
        updatedAt: staleNow,
        executorId: "worker-other",
        agentRound: 0,
        commitSha: "a".repeat(40),
      };
      const created = await createTaskWithAdmission(instance, {
        task: staleTask,
        idempotencyKey: "idempotency-" + staleTaskId,
        inputHash: "b".repeat(64),
        now: staleNow,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });
      expect(created).toMatchObject({ created: true, admissionReceipt: { taskId: staleTaskId } });

      instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_claim_candidates WHERE task_id = ?",
        staleTaskId,
      );
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_claim_candidates (task_id, executor_id, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?)",
        staleTaskId, WORKER_ID, staleNow, TENANT_ID, PROJECT_ID,
      );

      const runnableCreated = await makeTask(instance, runnableTaskId);
      const claimNow = Math.max(runnableCreated.now + 2, Date.now());
      const cursorKey = JSON.stringify([WORKER_ID, TENANT_ID, PROJECT_ID]);
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_claim_scan_cursors (executor_id, last_created_at, last_task_id, scan_complete, updated_at, tenant_id, project_id) VALUES (?, ?, ?, 1, ?, ?, ?)",
        cursorKey, runnableCreated.now, runnableTaskId, claimNow, TENANT_ID, PROJECT_ID,
      );

      const claimOperationId = "claim-stale-executor-candidate-filter";
      const assertion = await agentAssertion("claimTask", null, claimNow, claimOperationId);
      const result = await claim(instance, undefined, claimNow, assertion, 30_000, claimOperationId);

      expect(result).toMatchObject({ claimed: true, task: { taskId: runnableTaskId } });
      expect(instance.ctx.storage.sql.exec(
        "SELECT task_id FROM orchestrator_claim_candidates WHERE task_id = ?",
        staleTaskId,
      ).toArray()).toHaveLength(1);
      expect(leaseRow(instance, staleTaskId)).toMatchObject({ worker_id: null, lease_until: 0 });
      expect(leaseRow(instance, runnableTaskId)).toMatchObject({ worker_id: WORKER_ID });
    });
  });

  it("requires a signed Directory Start Permit and atomically records it with the first Lease generation", async () => {
    const ledger = ledgerFor("execution-start-valid-atomic");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-start-valid-task";
      const { now, created } = await makeTask(instance, taskId);
      const claimOperationId = "claim-operation-" + taskId;
      const workerAssertion = await agentAssertion("claimTask", taskId, now + 1, claimOperationId);
      const result = await claim(instance, taskId, now + 1, workerAssertion, 30_000, claimOperationId);

      expect(result).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        startReservationId: expect.stringMatching(/^start-/),
        executionPermitJti: expect.stringMatching(/^esp-/),
        claimOperationId,
        admissionReceipt: created.admissionReceipt,
      });
      const lease = leaseRow(instance, taskId);
      expect(lease).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
        lease_until: now + 1 + 30_000,
      });
      const receipts = startReceiptRows(instance, taskId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        start_reservation_id: result.startReservationId,
        permit_jti: result.executionPermitJti,
        task_id: taskId,
        tenant_id: TENANT_ID,
        project_id: PROJECT_ID,
        principal_id: result.task.principalId ?? receipts[0].principal_id,
        executor_id: WORKER_ID,
        lease_generation: 1,
        consumed_at: now + 1,
        claim_operation_id: claimOperationId,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(workerAssertion),
      ).one().count).toBe(1);
    });
  });

  it("rejects a valid but non-assigned executor before Directory reservation or assertion consumption", async () => {
    const ledger = ledgerFor("execution-start-competing-executor");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-start-competing-executor-task";
      const { now } = await makeTask(instance, taskId);
      const competingWorkerId = "worker-execution-start-competing";
      const claimOperationId = "claim-operation-competing-" + taskId;
      const assertionNow = Date.now();
      const workerAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: competingWorkerId,
        operation: "claimTask",
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        taskId,
        claimOperationId,
        nowMs: assertionNow,
      });

      const result = await instance.claimTask({
        workerId: competingWorkerId,
        workerAssertion,
        claimOperationId,
        leaseMs: 30_000,
        now: assertionNow,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      expect(result).toEqual({ claimed: false, reason: "ASSIGNEE_MISMATCH" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toEqual([]);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(workerAssertion),
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_start_attempts WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);

      const directory = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID));
      const reservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_directory_execution_start_reservations WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, TENANT_ID, PROJECT_ID,
        ).one().count
      ));
      expect(reservations).toBe(0);
    });
  });

  it("rejects a Start Permit replayed across Tasks and recovers the same prepared reservation with a fresh Permit", async () => {
    const ledger = ledgerFor("execution-start-cross-task-permit-replay");
    const firstTaskId = "execution-start-permit-replay-source-task";
    const secondTaskId = "execution-start-permit-replay-target-task";
    const secondClaimOperationId = "claim-operation-permit-replay-target-" + secondTaskId;
    let firstPermit;

    await runInDurableObject(ledger, async instance => {
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      const firstTask = await makeTask(instance, firstTaskId);

      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const result = await directory.reserveExecutionStart(input);
              if (result.reserved && result.permitIssued) {
                firstPermit = {
                  token: result.startPermit,
                  key: result.startPermitKey,
                  issuedAt: result.startPermitIssuedAt,
                  expiresAt: result.startPermitExpiresAt,
                  jti: result.startPermitJti,
                };
              }
              return result;
            },
          };
        },
      };
      const firstOperationId = "claim-operation-permit-replay-source-" + firstTaskId;
      const firstAssertion = await agentAssertion("claimTask", firstTaskId, firstTask.now + 1, firstOperationId);
      const first = await claim(instance, firstTaskId, firstTask.now + 1, firstAssertion, 30_000, firstOperationId);
      instance.env.TENANT_DIRECTORY = originalNamespace;
      expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });
      expect(firstPermit?.jti).toBe(first.executionPermitJti);

      const secondTask = await makeTask(instance, secondTaskId);
      const secondNow = Date.now();
      const secondAssertion = await agentAssertion("claimTask", secondTaskId, secondNow, secondClaimOperationId);
      let actualReservationId;

      // Simulate a Directory/service-boundary replay: return a validly signed
      // Permit from another Task while preserving the target reservation metadata.
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const result = await directory.reserveExecutionStart(input);
              if (result.reserved) actualReservationId = result.startReservationId;
              return {
                ...result,
                startPermit: firstPermit.token,
                startPermitKey: firstPermit.key,
                startPermitIssuedAt: firstPermit.issuedAt,
                startPermitExpiresAt: firstPermit.expiresAt,
                startPermitJti: firstPermit.jti,
              };
            },
          };
        },
      };
      const replayed = await claim(
        instance, secondTaskId, secondNow, secondAssertion, 30_000, secondClaimOperationId,
      );
      instance.env.TENANT_DIRECTORY = originalNamespace;

      expect(replayed).toEqual({ claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" });
      expect(actualReservationId).toMatch(/^start-/);
      expect(leaseRow(instance, secondTaskId)).toBeNull();
      expect(startReceiptRows(instance, secondTaskId)).toEqual([]);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(secondAssertion),
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT status FROM orchestrator_execution_start_attempts WHERE task_id = ? AND claim_operation_id = ?",
        secondTaskId, secondClaimOperationId,
      ).toArray()).toEqual([{ status: "PREPARED" }]);

      const directory = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
      const targetReservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT start_reservation_id, lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          TENANT_ID, PROJECT_ID, secondTaskId,
        ).toArray()
      ));
      expect(targetReservations).toEqual([{
        start_reservation_id: actualReservationId,
        lease_generation: 1,
      }]);

      const retryNow = secondNow + 1;
      const retryAssertion = await agentAssertion("claimTask", secondTaskId, retryNow, secondClaimOperationId);
      const recovered = await claim(
        instance, secondTaskId, retryNow, retryAssertion, 30_000, secondClaimOperationId,
      );
      expect(recovered).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        startReservationId: actualReservationId,
        claimOperationId: secondClaimOperationId,
      });
      expect(recovered.executionPermitJti).not.toBe(firstPermit.jti);
      expect(leaseRow(instance, secondTaskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
      });
      expect(startReceiptRows(instance, secondTaskId)).toHaveLength(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT status FROM orchestrator_execution_start_attempts WHERE task_id = ? AND claim_operation_id = ?",
        secondTaskId, secondClaimOperationId,
      ).toArray()).toEqual([{ status: "COMMITTED" }]);
    });
  });

  it("blocks execution when TenantDirectory membership is revoked before Start Reservation", async () => {
    const ledger = ledgerFor("execution-start-revocation-before-reservation");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-start-revoked-task";
      const { created, now } = await makeTask(instance, taskId);
      await revokeAdmissionMembership(created.admissionReceipt, now + 1);
      const workerAssertion = await agentAssertion("claimTask", taskId, now + 2);
      const result = await claim(instance, taskId, now + 2, workerAssertion);

      expect(result).toEqual({ claimed: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" });
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toEqual([]);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(workerAssertion),
      ).one().count).toBe(0);
    });
  });

  it("returns the original committed Lease on a retry after a lost Ledger acknowledgement", async () => {
    const ledger = ledgerFor("execution-start-lost-ack-retry");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-start-retry-task";
      const { now, created } = await makeTask(instance, taskId);
      const claimOperationId = "claim-operation-lost-ack-" + taskId;
      const firstAssertion = await agentAssertion("claimTask", taskId, now + 1, claimOperationId);
      const first = await claim(instance, taskId, now + 1, firstAssertion, 30_000, claimOperationId);
      expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });
      const before = leaseRow(instance, taskId);

      const retryAssertion = await agentAssertion("claimTask", taskId, now + 2, claimOperationId);
      const retry = await claim(instance, taskId, now + 2, retryAssertion, 30_000, claimOperationId);
      expect(retry).toMatchObject({
        claimed: true,
        replay: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        startReservationId: first.startReservationId,
        executionPermitJti: first.executionPermitJti,
        claimOperationId,
        admissionReceipt: created.admissionReceipt,
      });
      expect(retry.admissionReceipt).toEqual(first.admissionReceipt);
      expect(leaseRow(instance, taskId)).toEqual(before);
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti IN (?, ?)",
        assertionJti(firstAssertion), assertionJti(retryAssertion),
      ).one().count).toBe(2);
    });
  });

  it("rolls back permit, Worker assertion and Lease together when Ledger persistence aborts, then retries the same Directory reservation", async () => {
    const ledger = ledgerFor("execution-start-atomic-rollback");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-start-rollback-task";
      const { created, now } = await makeTask(instance, taskId);
      const claimOperationId = "claim-operation-rollback-" + taskId;
      const firstAssertion = await agentAssertion("claimTask", taskId, now + 1, claimOperationId);
      instance.ctx.storage.sql.exec(`
        CREATE TRIGGER reject_execution_start_receipt
        BEFORE INSERT ON orchestrator_execution_start_receipts
        WHEN NEW.task_id = 'execution-start-rollback-task'
        BEGIN
          SELECT RAISE(ABORT, 'forced_execution_start_receipt_abort');
        END
      `);

      await expect(claim(instance, taskId, now + 1, firstAssertion, 30_000, claimOperationId))
        .rejects.toThrow("forced_execution_start_receipt_abort");
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toEqual([]);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(firstAssertion),
      ).one().count).toBe(0);

      const directoryStub = env.TENANT_DIRECTORY.get(
        env.TENANT_DIRECTORY.idFromName(created.admissionReceipt.tenantId),
      );
      const reservations = await runInDurableObject(directoryStub, directory => (
        directory.ctx.storage.sql.exec(
          "SELECT start_reservation_id, request_digest FROM tenant_directory_execution_start_reservations WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, TENANT_ID, PROJECT_ID,
        ).toArray()
      ));
      expect(reservations).toHaveLength(1);

      instance.ctx.storage.sql.exec("DROP TRIGGER reject_execution_start_receipt");
      const retryAssertion = await agentAssertion("claimTask", taskId, now + 2, claimOperationId);
      const retried = await claim(instance, taskId, now + 2, retryAssertion, 30_000, claimOperationId);
      expect(retried).toMatchObject({
        claimed: true,
        leaseGeneration: 1,
        startReservationId: reservations[0].start_reservation_id,
      });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
    });
  });

  it("reuses the immutable Directory reservation after Ledger eviction following a local transaction abort", async () => {
    const ledger = ledgerFor("execution-start-ledger-eviction-retry");
    const taskId = "execution-start-ledger-eviction-task";
    const claimOperationId = "claim-operation-ledger-eviction-" + taskId;
    let now;
    let reservationId;
    let originalInstance;

    await runInDurableObject(ledger, async instance => {
      const { created, now: createdAt } = await makeTask(instance, taskId);
      now = createdAt;
      const firstAssertion = await agentAssertion("claimTask", taskId, now + 1, claimOperationId);
      instance.ctx.storage.sql.exec(`
        CREATE TRIGGER reject_eviction_execution_start_receipt
        BEFORE INSERT ON orchestrator_execution_start_receipts
        WHEN NEW.task_id = 'execution-start-ledger-eviction-task'
        BEGIN
          SELECT RAISE(ABORT, 'forced_eviction_execution_start_receipt_abort');
        END
      `);

      await expect(claim(instance, taskId, now + 1, firstAssertion, 30_000, claimOperationId))
        .rejects.toThrow("forced_eviction_execution_start_receipt_abort");
      expect(leaseRow(instance, taskId)).toBeNull();
      expect(startReceiptRows(instance, taskId)).toEqual([]);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(firstAssertion),
      ).one().count).toBe(0);

      const directoryStub = env.TENANT_DIRECTORY.get(
        env.TENANT_DIRECTORY.idFromName(created.admissionReceipt.tenantId),
      );
      const reservations = await runInDurableObject(directoryStub, directory => (
        directory.ctx.storage.sql.exec(
          "SELECT start_reservation_id, request_digest FROM tenant_directory_execution_start_reservations WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, TENANT_ID, PROJECT_ID,
        ).toArray()
      ));
      expect(reservations).toHaveLength(1);
      reservationId = reservations[0].start_reservation_id;

      instance.ctx.storage.sql.exec("DROP TRIGGER reject_eviction_execution_start_receipt");
      instance.__testEvictionSentinel = "volatile-ledger-before-eviction";
      originalInstance = instance;
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      instance.env.LEDGER_WORKER_ASSERTION_ACTIVE_KID = "test";
      expect(instance).not.toBe(originalInstance);
      expect(instance.__testEvictionSentinel).toBeUndefined();

      const retryAssertion = await agentAssertion("claimTask", taskId, now + 2, claimOperationId);
      const retried = await claim(instance, taskId, now + 2, retryAssertion, 30_000, claimOperationId);
      expect(retried).toMatchObject({
        claimed: true,
        leaseGeneration: 1,
        startReservationId: reservationId,
        claimOperationId,
      });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id, execution_permit_jti FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        start_reservation_id: reservationId,
        execution_permit_jti: retried.executionPermitJti,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);

      const directoryStub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID));
      const reservations = await runInDurableObject(directoryStub, directory => (
        directory.ctx.storage.sql.exec(
          "SELECT start_reservation_id, request_digest FROM tenant_directory_execution_start_reservations WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, TENANT_ID, PROJECT_ID,
        ).toArray()
      ));
      expect(reservations).toHaveLength(1);
      expect(reservations[0].start_reservation_id).toBe(reservationId);
    });
  });

  it("recovers a committed Directory reservation after Ledger eviction and a Task change before retry", async () => {
    const ledger = ledgerFor("execution-start-eviction-before-ledger-finalize");
    const taskId = "execution-start-eviction-before-finalize-task";
    const originalClaimOperationId = "claim-operation-evicted-original-" + taskId;
    const recoveryClaimOperationId = "claim-operation-evicted-recovery-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const originalAssertion = await agentAssertion(
        "claimTask", taskId, now + 1, originalClaimOperationId,
      );
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      let directoryCommitted = false;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const reserved = await directory.reserveExecutionStart(input);
              if (reserved.reserved) {
                const current = instance.ctx.storage.sql.exec(
                  "SELECT version, task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
                  taskId, TENANT_ID, PROJECT_ID,
                ).one();
                const task = JSON.parse(current.task_json);
                const nextVersion = current.version + 1;
                task.version = nextVersion;
                task.updatedAt = now + 2;
                instance.ctx.storage.sql.exec(
                  "UPDATE orchestrator_tasks SET version = ?, task_json = ?, updated_at = ? " +
                    "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ?",
                  nextVersion, JSON.stringify(task), task.updatedAt,
                  taskId, TENANT_ID, PROJECT_ID, current.version,
                );
                directoryCommitted = true;
              }
              // Simulate a lost Directory response after its reservation transaction committed.
              throw new Error("synthetic transport loss after Directory commit");
            },
          };
        },
      };

      const lostAcknowledgement = await claim(
        instance, taskId, now + 1, originalAssertion, 30_000, originalClaimOperationId,
      );
      instance.env.TENANT_DIRECTORY = originalNamespace;

      expect(directoryCommitted).toBe(true);
      expect(lostAcknowledgement).toEqual({
        claimed: false,
        reason: "EXECUTION_START_AUTHORITY_UNAVAILABLE",
      });
      expect(leaseRow(instance, taskId)).toBeNull();

      const directory = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
      const firstReservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT start_reservation_id, lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(firstReservations).toHaveLength(1);
      expect(firstReservations[0].lease_generation).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id, claim_operation_id, lease_generation, status FROM orchestrator_execution_start_attempts WHERE task_id = ?",
        taskId,
      ).toArray()).toEqual([{
        start_reservation_id: firstReservations[0].start_reservation_id,
        claim_operation_id: originalClaimOperationId,
        lease_generation: 1,
        status: "PREPARED",
      }]);
    });

    await evictDurableObject(ledger);

    await runInDurableObject(ledger, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = KEY_SET;
      instance.env.LEDGER_WORKER_ASSERTION_ACTIVE_KID = "test";
      const recoveryAssertion = await agentAssertion(
        "claimTask", taskId, Date.now() + 1, recoveryClaimOperationId,
      );
      const recovered = await instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: recoveryAssertion,
        claimOperationId: recoveryClaimOperationId,
        leaseMs: 30_000,
        now: Date.now() + 1,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      expect(recovered).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 2,
        claimOperationId: recoveryClaimOperationId,
      });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 2,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
      const attempts = instance.ctx.storage.sql.exec(
        "SELECT claim_operation_id, lease_generation, status, fence_reason FROM orchestrator_execution_start_attempts WHERE task_id = ? ORDER BY lease_generation",
        taskId,
      ).toArray();
      expect(attempts).toEqual([
        {
          claim_operation_id: originalClaimOperationId,
          lease_generation: 1,
          status: "FENCED",
          fence_reason: "TASK_SNAPSHOT_CHANGED",
        },
        {
          claim_operation_id: recoveryClaimOperationId,
          lease_generation: 2,
          status: "COMMITTED",
          fence_reason: null,
        },
      ]);
      const oldRetryNow = Date.now() + 1;
      const oldRetryAssertion = await agentAssertion(
        "claimTask", taskId, oldRetryNow, originalClaimOperationId,
      );
      expect(await claim(
        instance, taskId, oldRetryNow, oldRetryAssertion, 30_000, originalClaimOperationId,
      )).toEqual({ claimed: false, reason: "EXECUTION_START_STALE" });
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_execution_start_attempts SET status = 'PREPARED' WHERE claim_operation_id = ?",
        originalClaimOperationId,
      )).toThrow();
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_execution_start_attempts WHERE claim_operation_id = ?",
        originalClaimOperationId,
      )).toThrow();

      const directory = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(TENANT_ID));
      const reservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ? ORDER BY lease_generation",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(reservations.map(row => row.lease_generation)).toEqual([1, 2]);
    });
  });

  it("fences a stale Directory reservation and recovers with the next Ledger Lease generation", async () => {
    const ledger = ledgerFor("execution-start-stale-snapshot-recovery");
    const taskId = "execution-start-stale-snapshot-task";
    const originalClaimOperationId = "claim-operation-stale-original-" + taskId;
    const recoveryClaimOperationId = "claim-operation-stale-recovery-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { created, now } = await makeTask(instance, taskId);
      const originalAssertion = await agentAssertion(
        "claimTask", taskId, now + 1, originalClaimOperationId,
      );
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      let mutated = false;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const reserved = await directory.reserveExecutionStart(input);
              if (reserved.reserved) {
                const current = instance.ctx.storage.sql.exec(
                  "SELECT version, task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
                  taskId, TENANT_ID, PROJECT_ID,
                ).one();
                const task = JSON.parse(current.task_json);
                const nextVersion = current.version + 1;
                task.version = nextVersion;
                task.updatedAt = now + 2;
                instance.ctx.storage.sql.exec(
                  "UPDATE orchestrator_tasks SET version = ?, task_json = ?, updated_at = ? " +
                    "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ?",
                  nextVersion, JSON.stringify(task), task.updatedAt,
                  taskId, TENANT_ID, PROJECT_ID, current.version,
                );
                mutated = true;
              }
              return reserved;
            },
          };
        },
      };

      const stale = await claim(
        instance, taskId, now + 1, originalAssertion, 30_000, originalClaimOperationId,
      );
      instance.env.TENANT_DIRECTORY = originalNamespace;

      expect(mutated).toBe(true);
      expect(stale).toEqual({ claimed: false, reason: "EXECUTION_START_STALE" });
      expect(leaseRow(instance, taskId)).toBeNull();

      const directory = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
      const firstReservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT start_reservation_id, lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(firstReservations).toHaveLength(1);
      expect(firstReservations[0].lease_generation).toBe(1);

      const firstFence = instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id, request_digest, task_id, tenant_id, project_id, claim_operation_id, " +
          "lease_generation, preflight_task_version, observed_task_version, preflight_lease_generation, " +
          "observed_lease_generation, reason FROM orchestrator_execution_start_fence_events WHERE start_reservation_id = ?",
        firstReservations[0].start_reservation_id,
      ).toArray()[0];
      expect(firstFence).toMatchObject({
        start_reservation_id: firstReservations[0].start_reservation_id,
        task_id: taskId,
        tenant_id: TENANT_ID,
        project_id: PROJECT_ID,
        claim_operation_id: originalClaimOperationId,
        lease_generation: 1,
        preflight_task_version: 1,
        observed_task_version: 2,
        preflight_lease_generation: 0,
        observed_lease_generation: 0,
        reason: "TASK_SNAPSHOT_CHANGED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(originalAssertion),
      ).one().count).toBe(0);
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_execution_start_fence_events SET reason = 'LEASE_SNAPSHOT_CHANGED' WHERE start_reservation_id = ?",
        firstFence.start_reservation_id,
      )).toThrow();
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_execution_start_fence_events WHERE start_reservation_id = ?",
        firstFence.start_reservation_id,
      )).toThrow();

      const recoveryAssertion = await agentAssertion(
        "claimTask", taskId, now + 3, recoveryClaimOperationId,
      );
      const recovered = await claim(
        instance, taskId, now + 3, recoveryAssertion, 30_000, recoveryClaimOperationId,
      );
      expect(recovered).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 2,
        claimOperationId: recoveryClaimOperationId,
      });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 2,
      });
      const committedReceipts = startReceiptRows(instance, taskId);
      expect(committedReceipts).toHaveLength(1);
      expect(committedReceipts[0]).toMatchObject({
        start_reservation_id: recovered.startReservationId,
        lease_generation: 2,
        claim_operation_id: recoveryClaimOperationId,
      });
      const allReservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT start_reservation_id, lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ? ORDER BY lease_generation",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(allReservations.map(row => row.lease_generation)).toEqual([1, 2]);

      const sameOperationRetryAssertion = await agentAssertion(
        "claimTask", taskId, now + 4, originalClaimOperationId,
      );
      const sameOperationRetry = await claim(
        instance, taskId, now + 4, sameOperationRetryAssertion, 30_000, originalClaimOperationId,
      );
      expect(sameOperationRetry).toEqual({ claimed: false, reason: "EXECUTION_START_STALE" });
    });
  });

  it("fences a stale Lease snapshot and recovers with a later Ledger Lease generation", async () => {
    const ledger = ledgerFor("execution-start-stale-lease-recovery");
    const taskId = "execution-start-stale-lease-task";
    const originalClaimOperationId = "claim-operation-stale-lease-original-" + taskId;
    const recoveryClaimOperationId = "claim-operation-stale-lease-recovery-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_execution_leases " +
          "(task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) " +
          "VALUES (?, NULL, 1, 0, ?, ?, ?)",
        taskId, now, TENANT_ID, PROJECT_ID,
      );

      const originalAssertion = await agentAssertion(
        "claimTask", taskId, now + 1, originalClaimOperationId,
      );
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      let mutated = false;
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const reserved = await directory.reserveExecutionStart(input);
              if (reserved.reserved) {
                sql.exec(
                  "UPDATE orchestrator_execution_leases SET lease_generation = ?, updated_at = ? " +
                    "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
                  2, now + 2, taskId, TENANT_ID, PROJECT_ID, 1,
                );
                mutated = true;
              }
              return reserved;
            },
          };
        },
      };

      let stale;
      try {
        stale = await claim(
          instance, taskId, now + 1, originalAssertion, 30_000, originalClaimOperationId,
        );
      } finally {
        instance.env.TENANT_DIRECTORY = originalNamespace;
      }

      expect(mutated).toBe(true);
      expect(stale).toEqual({ claimed: false, reason: "EXECUTION_START_STALE" });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: null,
        lease_generation: 2,
        lease_until: 0,
      });
      expect(startReceiptRows(instance, taskId)).toEqual([]);

      const directory = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
      const firstReservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT start_reservation_id, lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(firstReservations).toHaveLength(1);
      expect(firstReservations[0].lease_generation).toBe(2);

      const fence = sql.exec(
        "SELECT * FROM orchestrator_execution_start_fence_events WHERE start_reservation_id = ?",
        firstReservations[0].start_reservation_id,
      ).one();
      expect(fence).toMatchObject({
        claim_operation_id: originalClaimOperationId,
        lease_generation: 2,
        preflight_task_version: 1,
        observed_task_version: 1,
        preflight_lease_generation: 1,
        observed_lease_generation: 2,
        reason: "LEASE_SNAPSHOT_CHANGED",
      });

      const recoveryAssertion = await agentAssertion(
        "claimTask", taskId, now + 3, recoveryClaimOperationId,
      );
      const recovered = await claim(
        instance, taskId, now + 3, recoveryAssertion, 30_000, recoveryClaimOperationId,
      );
      expect(recovered).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 3,
        claimOperationId: recoveryClaimOperationId,
      });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 3,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
      const allReservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ? ORDER BY lease_generation",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(allReservations.map(row => row.lease_generation)).toEqual([2, 3]);
    });
  });

  it("rejects a late Directory response after a newer claim fences the original intent", async () => {
    const ledger = ledgerFor("execution-start-late-directory-response");
    const taskId = "execution-start-late-response-task";
    const originalClaimOperationId = "claim-operation-late-original-" + taskId;
    const recoveryClaimOperationId = "claim-operation-late-recovery-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const originalNow = Math.max(now + 1, Date.now());
      const originalAssertion = await agentAssertion(
        "claimTask", taskId, originalNow, originalClaimOperationId,
      );
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      let signalDirectoryCommitted;
      const directoryCommitted = new Promise(resolve => {
        signalDirectoryCommitted = resolve;
      });
      let releaseDirectoryResponse;
      const responseGate = new Promise(resolve => {
        releaseDirectoryResponse = resolve;
      });
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const reserved = await directory.reserveExecutionStart(input);
              if (reserved.reserved && input.claimOperationId === originalClaimOperationId) {
                const sql = instance.ctx.storage.sql;
                const current = sql.exec(
                  "SELECT version, task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
                  taskId, TENANT_ID, PROJECT_ID,
                ).one();
                const task = JSON.parse(current.task_json);
                const nextVersion = current.version + 1;
                task.version = nextVersion;
                task.updatedAt = Date.now() + 1;
                sql.exec(
                  "UPDATE orchestrator_tasks SET version = ?, task_json = ?, updated_at = ? " +
                    "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ?",
                  nextVersion, JSON.stringify(task), task.updatedAt,
                  taskId, TENANT_ID, PROJECT_ID, current.version,
                );
                signalDirectoryCommitted(reserved);
                await responseGate;
              }
              return reserved;
            },
          };
        },
      };

      const originalPromise = instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: originalAssertion,
        claimOperationId: originalClaimOperationId,
        leaseMs: 30_000,
        now: originalNow,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });

      const firstReservation = await directoryCommitted;
      expect(firstReservation).toMatchObject({
        reserved: true,
        leaseGeneration: 1,
        claimOperationId: originalClaimOperationId,
      });
      instance.env.TENANT_DIRECTORY = originalNamespace;

      const recoveryNow = Math.max(originalNow + 1, Date.now());
      const recoveryAssertion = await agentAssertion(
        "claimTask", taskId, recoveryNow, recoveryClaimOperationId,
      );
      let recovery;
      let recoveryError;
      try {
        recovery = await instance.claimTask({
          workerId: WORKER_ID,
          workerAssertion: recoveryAssertion,
          claimOperationId: recoveryClaimOperationId,
          leaseMs: 30_000,
          now: recoveryNow,
          taskId,
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
        });
      } catch (error) {
        recoveryError = error;
      } finally {
        releaseDirectoryResponse();
      }
      const original = await originalPromise;
      if (recoveryError) throw recoveryError;

      expect(recovery).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 2,
        claimOperationId: recoveryClaimOperationId,
      });
      expect(original).toEqual({ claimed: false, reason: "EXECUTION_START_STALE" });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 2,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id, execution_permit_jti FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        start_reservation_id: recovery.startReservationId,
        execution_permit_jti: recovery.executionPermitJti,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(originalAssertion),
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT claim_operation_id, lease_generation, status FROM orchestrator_execution_start_attempts " +
          "WHERE task_id = ? ORDER BY lease_generation",
        taskId,
      ).toArray()).toEqual([
        {
          claim_operation_id: originalClaimOperationId,
          lease_generation: 1,
          status: "FENCED",
        },
        {
          claim_operation_id: recoveryClaimOperationId,
          lease_generation: 2,
          status: "COMMITTED",
        },
      ]);

      const directory = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
      const reservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ? ORDER BY lease_generation",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(reservations.map(row => row.lease_generation)).toEqual([1, 2]);
    });
  });

  it("rejects committed claim replay after immutable Task assignment drift", async () => {
    const ledger = ledgerFor("execution-start-committed-replay-task-drift");
    const taskId = "execution-start-committed-replay-task-drift-task";
    const claimOperationId = "claim-operation-committed-replay-task-drift-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const claimNow = Math.max(now + 1, Date.now());
      const firstAssertion = await agentAssertion("claimTask", taskId, claimNow, claimOperationId);
      const first = await claim(instance, taskId, claimNow, firstAssertion, 30_000, claimOperationId);
      expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const taskRow = instance.ctx.storage.sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      const mutated = JSON.parse(taskRow.task_json);
      mutated.executorId = "attacker-worker";
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        JSON.stringify(mutated), taskId, TENANT_ID, PROJECT_ID,
      );

      const retryNow = claimNow + 1;
      const retryAssertion = await agentAssertion("claimTask", taskId, retryNow, claimOperationId);
      const replay = await claim(instance, taskId, retryNow, retryAssertion, 30_000, claimOperationId);
      expect(replay).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
      });
    });
  });

  it("replays the same committed Lease for concurrent requests with one claim operation ID", async () => {
    const ledger = ledgerFor("execution-start-concurrent-same-operation-replay");
    const taskId = "execution-start-concurrent-same-operation-task";
    const claimOperationId = "claim-operation-concurrent-same-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const claimNow = Math.max(now + 1, Date.now());
      const assertions = await Promise.all([
        agentAssertion("claimTask", taskId, claimNow, claimOperationId),
        agentAssertion("claimTask", taskId, claimNow, claimOperationId),
      ]);
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      let calls = 0;
      let signalBothDirectoryResponses;
      const bothDirectoryResponses = new Promise(resolve => {
        signalBothDirectoryResponses = resolve;
      });
      let releaseSecondResponse;
      const secondResponseGate = new Promise(resolve => {
        releaseSecondResponse = resolve;
      });
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const callIndex = ++calls;
              const result = await directory.reserveExecutionStart(input);
              if (calls === 2) signalBothDirectoryResponses();
              await bothDirectoryResponses;
              if (callIndex === 2) await secondResponseGate;
              return result;
            },
          };
        },
      };

      const firstPromise = instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: assertions[0],
        claimOperationId,
        leaseMs: 30_000,
        now: claimNow,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      const secondPromise = instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: assertions[1],
        claimOperationId,
        leaseMs: 30_000,
        now: claimNow,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });

      let first;
      let second;
      try {
        await bothDirectoryResponses;
        first = await firstPromise;
      } finally {
        releaseSecondResponse();
        instance.env.TENANT_DIRECTORY = originalNamespace;
      }
      second = await secondPromise;

      expect(first).toMatchObject({
        claimed: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        claimOperationId,
      });
      expect(second).toMatchObject({
        claimed: true,
        replay: true,
        workerId: WORKER_ID,
        leaseGeneration: 1,
        claimOperationId,
        startReservationId: first.startReservationId,
        executionPermitJti: first.executionPermitJti,
      });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT start_reservation_id, execution_permit_jti FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one()).toEqual({
        start_reservation_id: first.startReservationId,
        execution_permit_jti: first.executionPermitJti,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT claim_operation_id, lease_generation, status FROM orchestrator_execution_start_attempts WHERE task_id = ?",
        taskId,
      ).toArray()).toEqual([{
        claim_operation_id: claimOperationId,
        lease_generation: 1,
        status: "COMMITTED",
      }]);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti IN (?, ?)",
        assertionJti(assertions[0]), assertionJti(assertions[1]),
      ).one().count).toBe(2);

      const directory = originalNamespace.get(originalNamespace.idFromName(TENANT_ID));
      const reservations = await runInDurableObject(directory, directoryInstance => (
        directoryInstance.ctx.storage.sql.exec(
          "SELECT start_reservation_id, lease_generation FROM tenant_directory_execution_start_reservations " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          TENANT_ID, PROJECT_ID, taskId,
        ).toArray()
      ));
      expect(reservations).toHaveLength(1);
      expect(reservations[0]).toMatchObject({
        start_reservation_id: first.startReservationId,
        lease_generation: 1,
      });
    });
  });

  it("does not replay a committed claim after Admission Receipt integrity changes before Ledger commit", async () => {
    const ledger = ledgerFor("execution-start-replay-admission-integrity");
    const taskId = "execution-start-replay-admission-integrity-task";
    const claimOperationId = "claim-operation-replay-admission-integrity-" + taskId;

    await runInDurableObject(ledger, async instance => {
      const { now } = await makeTask(instance, taskId);
      const claimNow = Math.max(now + 1, Date.now());
      const assertions = await Promise.all([
        agentAssertion("claimTask", taskId, claimNow, claimOperationId),
        agentAssertion("claimTask", taskId, claimNow, claimOperationId),
      ]);
      const originalNamespace = instance.env.TENANT_DIRECTORY;
      let calls = 0;
      let signalBothDirectoryResponses;
      const bothDirectoryResponses = new Promise(resolve => {
        signalBothDirectoryResponses = resolve;
      });
      let releaseSecondResponse;
      const secondResponseGate = new Promise(resolve => {
        releaseSecondResponse = resolve;
      });
      instance.env.TENANT_DIRECTORY = {
        idFromName: name => originalNamespace.idFromName(name),
        get: id => {
          const directory = originalNamespace.get(id);
          return {
            reserveExecutionStart: async input => {
              const callIndex = ++calls;
              const result = await directory.reserveExecutionStart(input);
              if (calls === 2) signalBothDirectoryResponses();
              await bothDirectoryResponses;
              if (callIndex === 2) await secondResponseGate;
              return result;
            },
          };
        },
      };

      const claimInput = assertion => ({
        workerId: WORKER_ID,
        workerAssertion: assertion,
        claimOperationId,
        leaseMs: 30_000,
        now: claimNow,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      const firstPromise = instance.claimTask(claimInput(assertions[0]));
      const secondPromise = instance.claimTask(claimInput(assertions[1]));
      let first;
      try {
        await bothDirectoryResponses;
        first = await firstPromise;
        expect(first).toMatchObject({ claimed: true, leaseGeneration: 1 });
        instance.ctx.storage.sql.exec(
          "UPDATE orchestrator_tasks SET input_hash = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          "c".repeat(64), taskId, TENANT_ID, PROJECT_ID,
        );
      } finally {
        releaseSecondResponse();
        instance.env.TENANT_DIRECTORY = originalNamespace;
      }
      const second = await secondPromise;
      expect(second).toEqual({ claimed: false, reason: "EXECUTION_START_STALE" });
      expect(leaseRow(instance, taskId)).toMatchObject({
        worker_id: WORKER_ID,
        lease_generation: 1,
        start_reservation_id: first.startReservationId,
        execution_permit_jti: first.executionPermitJti,
      });
      expect(startReceiptRows(instance, taskId)).toHaveLength(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti IN (?, ?)",
        assertionJti(assertions[0]), assertionJti(assertions[1]),
      ).one().count).toBe(1);
    });
  });

  it("fences a pre-v17 active Lease once and rejects the old Worker after migration", async () => {
    const ledger = ledgerFor("execution-start-v17-legacy-lease-fence");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-start-legacy-lease-task";
      const { now } = await makeTask(instance, taskId);
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_execution_leases " +
          "(task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?)",
        taskId, WORKER_ID, 7, now + 5_000, now, TENANT_ID, PROJECT_ID,
      );

      // Reconstruct a pre-v17 schema, including the later append-only attempt/fence tables.
      // The additive Lease columns remain, as they do after a v17 migration.
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 20");
      sql.exec("DROP TABLE orchestrator_execution_start_attempts");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 19");
      sql.exec("DROP TABLE orchestrator_execution_start_fence_events");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 18");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 17");
      sql.exec("DROP TABLE orchestrator_execution_start_receipts");
      instance.ensureSchema();

      const fenced = sql.exec(
        "SELECT worker_id, lease_generation, lease_until, start_reservation_id, execution_permit_jti " +
          "FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).toArray()[0];
      expect(fenced).toEqual({
        worker_id: null,
        lease_generation: 8,
        lease_until: 0,
        start_reservation_id: null,
        execution_permit_jti: null,
      });
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 24 });

      // The marker makes fencing a one-time migration effect.
      instance.ensureSchema();
      expect(sql.exec(
        "SELECT lease_generation FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one().lease_generation).toBe(8);

      const staleAssertion = await agentAssertion("renewLease", taskId, now + 2);
      const renewed = await instance.renewLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion: staleAssertion,
        leaseGeneration: 7,
        leaseMs: 30_000,
        now: now + 2,
      });
      expect(renewed).toEqual({ renewed: false, reason: "LEASE_FENCE_MISMATCH" });
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE jti = ?",
        assertionJti(staleAssertion),
      ).one().count).toBe(0);
    });
  });

  it("returns the immutable Task Admission Receipt with the authenticated current Lease snapshot", async () => {
    const ledger = ledgerFor("execution-state-admission-receipt");
    await runInDurableObject(ledger, async instance => {
      const taskId = "execution-state-receipt-task";
      const { now, created } = await makeTask(instance, taskId);
      const claimOperationId = "claim-operation-" + taskId;
      const claimAssertion = await agentAssertion("claimTask", taskId, now + 1, claimOperationId);
      const claimed = await claim(instance, taskId, now + 1, claimAssertion, 30_000, claimOperationId);
      expect(claimed.claimed).toBe(true);
      expect(claimed.admissionReceipt).toEqual(created.admissionReceipt);

      const readAssertion = await agentAssertion("readExecutionState", taskId, now + 2);
      const state = await instance.readExecutionState({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion: readAssertion,
        now: now + 2,
      });

      expect(state).toMatchObject({
        read: true,
        workerId: WORKER_ID,
        leaseCurrent: true,
        lease: {
          leaseGeneration: claimed.leaseGeneration,
          startReservationId: claimed.startReservationId,
          executionPermitJti: claimed.executionPermitJti,
        },
      });
      expect(state.lease).not.toHaveProperty("admissionReceipt");
      expect(JSON.stringify(state)).not.toContain(created.admissionReceipt.principalId);
      expect(JSON.stringify(state)).not.toContain(created.admissionReceipt.membershipId);
      expect(JSON.stringify(state)).not.toContain(created.admissionReceipt.policyDecisionId);

      const persistedReceipt = instance.ctx.storage.sql.exec(
        "SELECT principal_id, membership_id, policy_decision_id, grant_digest FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one();
      expect(persistedReceipt).toMatchObject({
        principal_id: created.admissionReceipt.principalId,
        membership_id: created.admissionReceipt.membershipId,
        policy_decision_id: created.admissionReceipt.policyDecisionId,
        grant_digest: created.admissionReceipt.grantDigest,
      });
    });
  });

});
