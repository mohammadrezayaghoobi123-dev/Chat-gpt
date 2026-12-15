import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission, seedVerifyingTaskForReviewTest } from "./task-admission-test-helper.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-review-handoff";
const PROJECT_ID = "project-review-handoff";
const WORKER_ID = "worker-review-handoff";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function agentAssertion(operation, taskId, now) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    nowMs: now,
  });
}

async function transition(instance, task, nextState, leaseGeneration, now, assertionOverride) {
  const workerAssertion = assertionOverride ??
    await agentAssertion("transitionTask", task.taskId, now);
  return instance.transitionTask({
    taskId: task.taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    expectedVersion: task.version,
    expectedState: task.state,
    nextState,
    actor: {
      id: WORKER_ID,
      role: "agent",
      authenticated: true,
      identityVerified: true,
    },
    evidence: {},
    now,
    workerId: WORKER_ID,
    workerAssertion,
    leaseGeneration,
  });
}

describe("OrchestratorLedger reviewer handoff boundary", () => {
  it("rejects executor-driven REVIEW_PENDING until the dedicated atomic review handoff exists", async () => {
    const ledger = ledgerFor("review-handoff-requires-ledger-boundary");
    await runInDurableObject(ledger, async instance => {
      const now = Date.now();
      const taskId = "review-handoff-task";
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
        idempotencyKey: "review-handoff-idempotency",
        inputHash: "b".repeat(64),
        now,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });
      expect(created.created).toBe(true);

      const claimOperationId = "claim-review-handoff-task";
      const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID,
        operation: "claimTask",
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        taskId,
        claimOperationId,
        nowMs: now + 1,
      });
      const claimed = await instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: claimAssertion,
        claimOperationId,
        leaseMs: 30_000,
        now: now + 1,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      expect(claimed.claimed).toBe(true);
      const leaseBefore = instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one();

      let current = claimed.task;
      const running = await transition(instance, current, "RUNNING", claimed.leaseGeneration, now + 2);
      expect(running.updated).toBe(true);
      current = running.task;
      current = seedVerifyingTaskForReviewTest(instance, {
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID, workerId: WORKER_ID, now: now + 3,
      });

      const rejectedAssertion = await agentAssertion("transitionTask", taskId, now + 4);
      const reviewPending = await transition(
        instance, current, "REVIEW_PENDING", claimed.leaseGeneration, now + 4,
        rejectedAssertion,
      );

      expect(reviewPending).toEqual({
        updated: false,
        reason: "REVIEW_HANDOFF_REQUIRED",
      });
      const replayedReviewPending = await transition(
        instance, current, "REVIEW_PENDING", claimed.leaseGeneration, now + 4,
        rejectedAssertion,
      );
      expect(replayedReviewPending).toEqual({
        updated: false,
        reason: "AUTHENTICATED_WORKER_REQUIRED",
      });
      expect(instance.getTask({ taskId, tenantId: TENANT_ID, projectId: PROJECT_ID })).toMatchObject({
        state: "VERIFYING",
        version: current.version,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one()).toEqual(leaseBefore);
    });
  });
});
