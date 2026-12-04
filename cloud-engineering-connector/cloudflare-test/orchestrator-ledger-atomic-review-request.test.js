import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-atomic-review";
const PROJECT_ID = "project-atomic-review";
const WORKER_ID = "worker-atomic-review";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function assertion(operation, taskId, now, extra = {}) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: WORKER_ID,
    operation,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    nowMs: now,
    ...extra,
  });
}

async function transition(instance, task, nextState, leaseGeneration, now) {
  return instance.transitionTask({
    taskId: task.taskId,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    expectedVersion: task.version,
    expectedState: task.state,
    nextState,
    actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
    evidence: {},
    now,
    workerId: WORKER_ID,
    workerAssertion: await assertion("transitionTask", task.taskId, now),
    leaseGeneration,
  });
}

describe("OrchestratorLedger atomic completion review request", () => {
  it("atomically moves an admitted VERIFYING Task into review and fences its execution Lease", async () => {
    const ledger = ledgerFor("atomic-completion-review-request");
    await runInDurableObject(ledger, async instance => {
    instance.env.COMPLETION_REVIEW_POLICY_VERSION = "completion-policy-v1";
      const now = Date.now();
      const taskId = "atomic-review-task";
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
        commitSha: "c".repeat(40),
        acceptanceContract: { version: "acceptance-v1", criteria: [{ criterionId: "verify-commit-provenance" }] },
      };
      const created = await createTaskWithAdmission(instance, {
        task,
        idempotencyKey: "atomic-review-admission",
        inputHash: "d".repeat(64),
        now,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });
      expect(created.created).toBe(true);

      const claimOperationId = "atomic-review-claim";
      const claim = await instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: await assertion("claimTask", taskId, now + 1, { claimOperationId }),
        claimOperationId,
        leaseMs: 30_000,
        now: now + 1,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      expect(claim.claimed).toBe(true);

      let current = claim.task;
      const running = await transition(instance, current, "RUNNING", claim.leaseGeneration, now + 2);
      expect(running.updated).toBe(true);
      current = running.task;
      const verifying = await transition(instance, current, "VERIFYING", claim.leaseGeneration, now + 3);
      expect(verifying.updated).toBe(true);
      current = verifying.task;

      const reviewRequestId = "review-request-atomic-1";
      const result = await instance.beginCompletionReview({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: current.version,
        workerId: WORKER_ID,
        workerAssertion: await assertion("beginCompletionReview", taskId, now + 4),
        leaseGeneration: claim.leaseGeneration,
        reviewRequestId,
        evidenceDigest: "e".repeat(64),
        policyVersion: "completion-policy-v1",
        now: now + 4,
      });

      expect(result.started).toBe(true);
      expect(result.task).toMatchObject({
        taskId,
        state: "REVIEW_PENDING",
        version: current.version + 1,
        commitSha: task.commitSha,
      });
      expect(result.reviewRequest).toMatchObject({
        reviewRequestId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        taskId,
        taskVersion: current.version + 1,
        executorId: WORKER_ID,
        commitSha: task.commitSha,
        evidenceDigest: "e".repeat(64),
        policyVersion: "completion-policy-v1",
        status: "PENDING",
      });

      const leaseAfter = instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one();
      expect(leaseAfter.worker_id).toBeNull();
      expect(leaseAfter.lease_until).toBe(0);
      expect(leaseAfter.lease_generation).toBe(claim.leaseGeneration + 1);

      const persistedRequest = instance.ctx.storage.sql.exec(
        "SELECT * FROM orchestrator_completion_review_requests WHERE review_request_id = ? AND tenant_id = ? AND project_id = ?",
        reviewRequestId, TENANT_ID, PROJECT_ID,
      ).one();
      expect(persistedRequest.task_id).toBe(taskId);
      expect(persistedRequest.commit_sha).toBe(task.commitSha);
      expect(persistedRequest.evidence_digest).toBe("e".repeat(64));
      expect(persistedRequest.status).toBe("PENDING");
      expect(persistedRequest).toHaveProperty("challenge_nonce");
      expect(persistedRequest.challenge_nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const initialReviewLease = instance.ctx.storage.sql.exec(
        "SELECT reviewer_id, lease_generation, lease_until FROM orchestrator_completion_review_leases WHERE review_request_id = ?",
        reviewRequestId,
      ).one();
      expect(initialReviewLease).toEqual({
        reviewer_id: null,
        lease_generation: 0,
        lease_until: 0,
      });

      const outbox = instance.ctx.storage.sql.exec(
        "SELECT event_type, status FROM orchestrator_outbox_events WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        reviewRequestId, TENANT_ID, PROJECT_ID,
      ).one();
      expect(outbox).toEqual({ event_type: "TASK_REVIEW_REQUESTED", status: "PENDING" });
      expect(JSON.parse(instance.ctx.storage.sql.exec(
        "SELECT payload_json FROM orchestrator_outbox_events WHERE event_id = ?",
        reviewRequestId,
      ).one().payload_json).challengeNonce).toBe(persistedRequest.challenge_nonce);

      const staleRelease = await instance.releaseLease({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workerId: WORKER_ID,
        workerAssertion: await assertion("releaseLease", taskId, now + 5),
        leaseGeneration: claim.leaseGeneration,
        now: now + 5,
      });
      expect(staleRelease).toEqual({ released: false, reason: "LEASE_FENCE_MISMATCH" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one()).toEqual({
        worker_id: null,
        lease_generation: claim.leaseGeneration + 1,
        lease_until: 0,
      });

      expect(JSON.parse(instance.ctx.storage.sql.exec(
        "SELECT payload_json FROM orchestrator_outbox_events WHERE event_id = ?",
        reviewRequestId,
      ).one().payload_json).commitSha).toBe(task.commitSha);
      expect(() => instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_completion_review_requests SET evidence_digest = ? WHERE review_request_id = ?",
        "9".repeat(64), reviewRequestId,
      )).toThrow();
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      )).toThrow();

      // A publisher may complete the Outbox event and a reviewer may advance
      // request status before the original caller retries after response loss.
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_completion_review_requests SET status = 'IN_PROGRESS', updated_at = ? WHERE review_request_id = ?",
        now + 5, reviewRequestId,
      );
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'COMPLETED', updated_at = ? WHERE event_id = ?",
        now + 5, reviewRequestId,
      );

      const retryAssertion = await assertion("beginCompletionReview", taskId, now + 6);
      const replay = await instance.beginCompletionReview({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: current.version,
        workerId: WORKER_ID,
        workerAssertion: retryAssertion,
        leaseGeneration: claim.leaseGeneration,
        reviewRequestId,
        evidenceDigest: "e".repeat(64),
        policyVersion: "completion-policy-v1",
        now: now + 6,
      });
      expect(replay).toMatchObject({
        started: true,
        replay: true,
        task: { taskId, state: "REVIEW_PENDING", version: current.version + 1 },
        reviewRequest: { reviewRequestId, status: "IN_PROGRESS" },
      });

      expect(replay.outbox.event.status).toBe("COMPLETED");

      const replayedAssertion = await instance.beginCompletionReview({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: current.version,
        workerId: WORKER_ID,
        workerAssertion: retryAssertion,
        leaseGeneration: claim.leaseGeneration,
        reviewRequestId,
        evidenceDigest: "e".repeat(64),
        policyVersion: "completion-policy-v1",
        now: now + 6,
      });
      expect(replayedAssertion).toEqual({
        started: false,
        reason: "AUTHENTICATED_WORKER_REQUIRED",
      });

      const conflictingReplay = await instance.beginCompletionReview({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: current.version,
        workerId: WORKER_ID,
        workerAssertion: await assertion("beginCompletionReview", taskId, now + 7),
        leaseGeneration: claim.leaseGeneration,
        reviewRequestId,
        evidenceDigest: "9".repeat(64),
        policyVersion: "completion-policy-v1",
        now: now + 7,
      });
      expect(conflictingReplay).toMatchObject({
        started: false,
        reason: "REVIEW_REQUEST_CONFLICT",
      });

      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_requests WHERE task_id = ?",
        taskId,
      ).one().count).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_outbox_events WHERE event_id = ?",
        reviewRequestId,
      ).one().count).toBe(1);
    });
  });
});


  it("rolls back Task, Lease, review request and assertion consumption when Outbox insertion conflicts", async () => {
    const ledger = ledgerFor("atomic-completion-review-outbox-rollback");
    await runInDurableObject(ledger, async instance => {
    instance.env.COMPLETION_REVIEW_POLICY_VERSION = "completion-policy-v1";
      const now = Date.now();
      const taskId = "atomic-review-rollback-task";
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
        commitSha: "f".repeat(40),
        acceptanceContract: { version: "acceptance-v1", criteria: [{ criterionId: "verify-commit-provenance" }] },
      };
      const created = await createTaskWithAdmission(instance, {
        task,
        idempotencyKey: "atomic-review-rollback-admission",
        inputHash: "1".repeat(64),
        now,
        workerKeySet: KEY_SET,
        provisionExecutionStart: true,
      });
      expect(created.created).toBe(true);

      const claimOperationId = "atomic-review-rollback-claim";
      const claim = await instance.claimTask({
        workerId: WORKER_ID,
        workerAssertion: await assertion("claimTask", taskId, now + 1, { claimOperationId }),
        claimOperationId,
        leaseMs: 30_000,
        now: now + 1,
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
      });
      expect(claim.claimed).toBe(true);

      let current = claim.task;
      const running = await transition(instance, current, "RUNNING", claim.leaseGeneration, now + 2);
      expect(running.updated).toBe(true);
      current = running.task;
      const verifying = await transition(instance, current, "VERIFYING", claim.leaseGeneration, now + 3);
      expect(verifying.updated).toBe(true);
      current = verifying.task;

      const reviewRequestId = "review-request-rollback-1";
      const reviewAssertion = await assertion("beginCompletionReview", taskId, now + 4);
      const leaseBefore = instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one();

      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_outbox_events " +
          "(event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) " +
          "VALUES (?, ?, ?, 'UNRELATED_EVENT', '{}', 'PENDING', 0, NULL, 0, 0, ?, ?, ?, ?)",
        reviewRequestId, "preexisting-outbox-collision", taskId,
        now + 4, now + 4, TENANT_ID, PROJECT_ID,
      );

      await expect(instance.beginCompletionReview({
        taskId,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        expectedVersion: current.version,
        workerId: WORKER_ID,
        workerAssertion: reviewAssertion,
        leaseGeneration: claim.leaseGeneration,
        reviewRequestId,
        evidenceDigest: "2".repeat(64),
        policyVersion: "completion-policy-v1",
        now: now + 4,
      })).rejects.toMatchObject({ code: "OUTBOX_CONFLICT" });

      expect(instance.getTask({ taskId, tenantId: TENANT_ID, projectId: PROJECT_ID })).toMatchObject({
        state: "VERIFYING",
        version: current.version,
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      ).one()).toEqual(leaseBefore);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_completion_review_requests WHERE review_request_id = ?",
        reviewRequestId,
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ? AND operation = 'beginCompletionReview'",
        WORKER_ID,
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT event_type FROM orchestrator_outbox_events WHERE event_id = ?",
        reviewRequestId,
      ).one().event_type).toBe("UNRELATED_EVENT");
    });
  });


it("fails closed when no authoritative completion-review policy version is configured", async () => {
  const ledger = ledgerFor("review-policy-version-required");
  await runInDurableObject(ledger, async instance => {
    delete instance.env.COMPLETION_REVIEW_POLICY_VERSION;
    const result = await instance.beginCompletionReview({
      taskId: "unconfigured-policy-task",
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      expectedVersion: 1,
      workerId: WORKER_ID,
      leaseGeneration: 1,
      reviewRequestId: "review-request-no-policy",
      evidenceDigest: "3".repeat(64),
      now: Date.now(),
    });
    expect(result).toEqual({
      started: false,
      reason: "REVIEW_POLICY_NOT_CONFIGURED",
    });
  });
});
