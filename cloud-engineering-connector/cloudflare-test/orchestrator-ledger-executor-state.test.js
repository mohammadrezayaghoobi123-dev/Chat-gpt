import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });
const TENANT_ID = "tenant-alpha";
const PROJECT_ID = "project-red";
const WORKER_ID = "worker-a";
let NOW;

beforeEach(() => { NOW = Date.now(); });

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

async function createAssignedTask(instance, taskId) {
  return createTaskWithAdmission(instance, {
    task: {
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      state: "SCHEDULED", version: 1, createdAt: NOW, updatedAt: NOW,
      executorId: WORKER_ID, agentRound: 0,
    },
    idempotencyKey: "idempotency-" + taskId,
    inputHash: "d".repeat(64),
    now: NOW,
    workerKeySet: KEY_SET,
    provisionExecutionStart: true,
  });
}

async function claimAssertionFor(workerId, taskId, claimOperationId, now) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: workerId,
    operation: "claimTask",
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    claimOperationId,
    nowMs: now,
  });
}

async function assertionFor(workerId, taskId, now) {
  return createAgentWorkerAssertion(KEY_SET, "test", {
    subject: workerId,
    operation: "readExecutionState",
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    taskId,
    nowMs: now,
  });
}

describe("OrchestratorLedger Executor state reconciliation", () => {
  it("returns only the authenticated assignee's scoped Task and current Lease fence", async () => {
    const ledger = ledgerFor("executor-state-read-positive");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-task";
      await createAssignedTask(instance, taskId);
      const now = NOW + 1;
      const claimOperationId = "claim-executor-state-task";
      const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID, operation: "claimTask", tenantId: TENANT_ID,
        projectId: PROJECT_ID, taskId, claimOperationId, nowMs: now,
      });
      const claimed = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: claimAssertion,
        claimOperationId, leaseMs: 30_000, now,
      });
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });

      const readNow = now + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, readNow);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now: readNow,
      });

      expect(result).toMatchObject({
        read: true,
        workerId: WORKER_ID,
        task: { taskId, tenantId: TENANT_ID, projectId: PROJECT_ID, executorId: WORKER_ID },
        lease: { leaseGeneration: 1, startReservationId: claimed.startReservationId },
        leaseCurrent: true,
      });
      expect(result.lease).not.toHaveProperty("workerAssertion");
      expect(result.lease).not.toHaveProperty("leaseToken");
      expect(result.lease).not.toHaveProperty("admissionReceipt");
      expect(JSON.stringify(result)).not.toContain("principalId");
      expect(JSON.stringify(result)).not.toContain("membershipId");
      expect(JSON.stringify(result)).not.toContain("policyDecisionId");
      expect(JSON.stringify(result)).not.toContain("grantDigest");
    });
  });

  it("fails closed when the Task input hash diverges from its immutable Admission Receipt", async () => {
    const ledger = ledgerFor("executor-state-input-hash-integrity");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-input-hash-task";
      await createAssignedTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET input_hash = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        "e".repeat(64), taskId, TENANT_ID, PROJECT_ID,
      );

      const now = NOW + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, now);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now,
      });
      expect(result).toEqual({ read: false, reason: "LEDGER_INTEGRITY_ERROR" });
    });
  });

  it("fails closed when Task JSON disagrees with indexed Ledger metadata", async () => {
    const ledger = ledgerFor("executor-state-task-metadata-integrity");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-task-metadata-task";
      await createAssignedTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.state', 'RUNNING', '$.version', 2, '$.updatedAt', ?) WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        NOW + 2, taskId, TENANT_ID, PROJECT_ID,
      );

      const now = NOW + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, now);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now,
      });
      expect(result).toEqual({ read: false, reason: "LEDGER_INTEGRITY_ERROR" });
    });
  });

  it("fails closed when immutable Task assignment drifts from its Admission snapshot", async () => {
    const ledger = ledgerFor("executor-state-admission-snapshot-drift");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-admission-snapshot-drift-task";
      await createAssignedTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.executorId', ?) WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        "attacker-worker", taskId, TENANT_ID, PROJECT_ID,
      );

      const now = NOW + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, now);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now,
      });
      expect(result).toEqual({ read: false, reason: "LEDGER_INTEGRITY_ERROR" });
    });
  });

  it("does not disclose a Task to a different Executor identity", async () => {
    const ledger = ledgerFor("executor-state-read-wrong-worker");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-private-task";
      await createAssignedTask(instance, taskId);
      const workerAssertion = await assertionFor("worker-b", taskId, NOW + 1);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: "worker-b", workerAssertion, now: NOW + 1,
      });
      expect(result).toEqual({ read: false, reason: "NOT_FOUND" });
    });
  });

  it("returns the newer lease generation so a stale Executor can fence itself", async () => {
    const ledger = ledgerFor("executor-state-read-new-generation");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-generation-task";
      await createAssignedTask(instance, taskId);
      const claimNow = NOW + 1;
      const claimOperationId = "claim-executor-state-generation";
      const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID, operation: "claimTask", tenantId: TENANT_ID,
        projectId: PROJECT_ID, taskId, claimOperationId, nowMs: claimNow,
      });
      await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: claimAssertion,
        claimOperationId, leaseMs: 30_000, now: claimNow,
      });
      const releaseNow = claimNow + 1;
      const releaseAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID, operation: "releaseLease", tenantId: TENANT_ID,
        projectId: PROJECT_ID, taskId, nowMs: releaseNow,
      });
      expect(await instance.releaseLease({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: releaseAssertion,
        leaseGeneration: 1, now: releaseNow,
      })).toMatchObject({ released: true });

      const nextClaimNow = releaseNow + 1;
      const nextClaimOperationId = "claim-executor-state-generation-next";
      const nextClaimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID, operation: "claimTask", tenantId: TENANT_ID,
        projectId: PROJECT_ID, taskId, claimOperationId: nextClaimOperationId, nowMs: nextClaimNow,
      });
      const nextClaim = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: nextClaimAssertion,
        claimOperationId: nextClaimOperationId, leaseMs: 30_000, now: nextClaimNow,
      });
      expect(nextClaim).toMatchObject({ claimed: true, leaseGeneration: 2 });
      const readNow = nextClaimNow + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, readNow);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now: readNow,
      });
      expect(result).toMatchObject({ read: true, lease: { leaseGeneration: 2 } });
      expect(result.leaseCurrent).toBe(true);
    });
  });

  it("consumes each state-read assertion exactly once", async () => {
    const ledger = ledgerFor("executor-state-read-replay");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-replay-task";
      await createAssignedTask(instance, taskId);
      const now = NOW + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, now);
      const input = {
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now,
      };
      expect(await instance.readExecutionState(input)).toMatchObject({ read: true });
      expect(await instance.readExecutionState(input))
        .toMatchObject({ read: false, reason: "AUTHENTICATED_WORKER_REQUIRED" });
    });
  });
});


  it("marks the lease non-current once the Task leaves the Executor-owned states", async () => {
    const ledger = ledgerFor("executor-state-read-review-pending");
    await runInDurableObject(ledger, async instance => {
      const taskId = "executor-state-review-task";
      await createAssignedTask(instance, taskId);
      const claimNow = NOW + 1;
      const claimOperationId = "claim-executor-state-review";
      const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
        subject: WORKER_ID, operation: "claimTask", tenantId: TENANT_ID,
        projectId: PROJECT_ID, taskId, claimOperationId, nowMs: claimNow,
      });
      const claimed = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: claimAssertion,
        claimOperationId, leaseMs: 30_000, now: claimNow,
      });
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET state = 'REVIEW_PENDING', version = 2, task_json = json_set(task_json, '$.state', 'REVIEW_PENDING', '$.version', 2) WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      );
      const readNow = claimNow + 1;
      const workerAssertion = await assertionFor(WORKER_ID, taskId, readNow);
      const result = await instance.readExecutionState({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, now: readNow,
      });
      expect(result).toMatchObject({ read: true, task: { state: "REVIEW_PENDING" }, leaseCurrent: false });
    });
  });


it("authenticates before disclosing the Ledger artifact-verification gate", async () => {
  const ledger = ledgerFor("executor-verification-authentication-order");
  await runInDurableObject(ledger, async instance => {
    const result = await instance.transitionTask({
      taskId: "untrusted-task",
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      workerId: WORKER_ID,
      workerAssertion: "invalid-or-missing",
      leaseGeneration: 1,
      expectedVersion: 1,
      expectedState: "RUNNING",
      nextState: "VERIFYING",
      actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
      evidence: { resultDigest: "e".repeat(64), artifactRefs: ["artifact://fabricated"] },
      now: NOW + 1,
    });
    expect(result).toEqual({ updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" });
  });
});

it("fails closed at the Ledger boundary before handing a Task to independent verification", async () => {
  const ledger = ledgerFor("executor-state-verification-handoff");
  await runInDurableObject(ledger, async instance => {
    const taskId = "executor-verification-handoff-task";
    await createAssignedTask(instance, taskId);
    const claimNow = NOW + 1;
    const claimOperationId = "claim-executor-verification-handoff";
    const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
      subject: WORKER_ID, operation: "claimTask", tenantId: TENANT_ID,
      projectId: PROJECT_ID, taskId, claimOperationId, nowMs: claimNow,
    });
    const claimed = await instance.claimTask({
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      workerId: WORKER_ID, workerAssertion: claimAssertion,
      claimOperationId, leaseMs: 30_000, now: claimNow,
    });
    expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });

    const runningNow = claimNow + 1;
    const runningAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
      subject: WORKER_ID, operation: "transitionTask", tenantId: TENANT_ID,
      projectId: PROJECT_ID, taskId, nowMs: runningNow,
    });
    const running = await instance.transitionTask({
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      workerId: WORKER_ID, workerAssertion: runningAssertion,
      leaseGeneration: 1, expectedVersion: 1, expectedState: "SCHEDULED",
      nextState: "RUNNING",
      actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
      evidence: {}, now: runningNow,
    });
    expect(running).toMatchObject({ updated: true, task: { state: "RUNNING", version: 2 } });

    const verifyingNow = runningNow + 1;
    const verifyingAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
      subject: WORKER_ID, operation: "transitionTask", tenantId: TENANT_ID,
      projectId: PROJECT_ID, taskId, nowMs: verifyingNow,
    });
    const verifying = await instance.transitionTask({
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      workerId: WORKER_ID, workerAssertion: verifyingAssertion,
      leaseGeneration: 1, expectedVersion: 2, expectedState: "RUNNING",
      nextState: "VERIFYING",
      actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
      evidence: { resultDigest: "e".repeat(64), artifactRefs: ["artifact://fabricated"] },
      now: verifyingNow,
    });
    expect(verifying).toEqual({ updated: false, reason: "ARTIFACT_VERIFICATION_UNAVAILABLE" });

    const replay = await instance.transitionTask({
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      workerId: WORKER_ID, workerAssertion: verifyingAssertion,
      leaseGeneration: 1, expectedVersion: 2, expectedState: "RUNNING",
      nextState: "VERIFYING",
      actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
      evidence: { resultDigest: "e".repeat(64), artifactRefs: ["artifact://fabricated"] },
      now: verifyingNow,
    });
    expect(replay).toEqual({ updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" });

    const readNow = verifyingNow + 1;
    const readAssertion = await assertionFor(WORKER_ID, taskId, readNow);
    const state = await instance.readExecutionState({
      taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
      workerId: WORKER_ID, workerAssertion: readAssertion, now: readNow,
    });
    expect(state).toMatchObject({
      read: true,
      task: { state: "RUNNING", version: 2 },
      leaseCurrent: true,
      lease: { leaseGeneration: 1 },
    });
  });
});


describe("OrchestratorLedger Executor outcome lease release", () => {
  it.each(["BLOCKED", "FAILED", "RETRY_WAIT"])(
    "atomically releases the current Executor lease when transitioning to %s",
    async nextState => {
      const ledger = ledgerFor("executor-outcome-release-" + nextState.toLowerCase());
      await runInDurableObject(ledger, async instance => {
        const taskId = "executor-outcome-" + nextState.toLowerCase() + "-task";
        await createAssignedTask(instance, taskId);
        const claimNow = NOW + 1;
        const claimOperationId = "claim-" + taskId;
        const claimAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
          subject: WORKER_ID, operation: "claimTask", tenantId: TENANT_ID,
          projectId: PROJECT_ID, taskId, claimOperationId, nowMs: claimNow,
        });
        const claimed = await instance.claimTask({
          taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
          workerId: WORKER_ID, workerAssertion: claimAssertion,
          claimOperationId, leaseMs: 30_000, now: claimNow,
        });
        expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1 });

        const runningNow = claimNow + 1;
        const runningAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
          subject: WORKER_ID, operation: "transitionTask", tenantId: TENANT_ID,
          projectId: PROJECT_ID, taskId, nowMs: runningNow,
        });
        const running = await instance.transitionTask({
          taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
          workerId: WORKER_ID, workerAssertion: runningAssertion,
          leaseGeneration: 1, expectedVersion: 1, expectedState: "SCHEDULED",
          nextState: "RUNNING",
          actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
          evidence: {}, now: runningNow,
        });
        expect(running).toMatchObject({ updated: true, task: { state: "RUNNING", version: 2 } });

        const transitionNow = runningNow + 1;
        const transitionAssertion = await createAgentWorkerAssertion(KEY_SET, "test", {
          subject: WORKER_ID, operation: "transitionTask", tenantId: TENANT_ID,
          projectId: PROJECT_ID, taskId, nowMs: transitionNow,
        });
        const transition = await instance.transitionTask({
          taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
          workerId: WORKER_ID, workerAssertion: transitionAssertion,
          leaseGeneration: 1, expectedVersion: 2, expectedState: "RUNNING",
          nextState,
          actor: { id: WORKER_ID, role: "agent", authenticated: true, identityVerified: true },
          evidence: {}, now: transitionNow,
        });
        expect(transition).toMatchObject({ updated: true, task: { state: nextState, version: 3 } });

        const lease = await instance.ctx.storage.sql.exec(
          "SELECT worker_id, lease_until, lease_generation FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, TENANT_ID, PROJECT_ID,
        ).one();
        expect(lease).toEqual({ worker_id: null, lease_until: 0, lease_generation: 1 });
      });
    },
  );
});


describe("OrchestratorLedger claim admission-integrity boundary", () => {
  it("rejects a Task input hash mismatch before issuing a Lease or execution-start intent", async () => {
    const ledger = ledgerFor("claim-integrity-input-hash");
    await runInDurableObject(ledger, async instance => {
      const taskId = "claim-integrity-input-hash-task";
      await createAssignedTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET input_hash = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        "e".repeat(64), taskId, TENANT_ID, PROJECT_ID,
      );
      const now = NOW + 1;
      const claimOperationId = "claim-integrity-input-hash-operation";
      const workerAssertion = await claimAssertionFor(WORKER_ID, taskId, claimOperationId, now);
      const result = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, claimOperationId, leaseMs: 30_000, now,
      });
      expect(result).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT task_id FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).toArray()).toHaveLength(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_start_attempts WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);
    });
  });

  it("rejects Task JSON that disagrees with indexed state/version before issuing a Lease", async () => {
    const ledger = ledgerFor("claim-integrity-task-metadata");
    await runInDurableObject(ledger, async instance => {
      const taskId = "claim-integrity-task-metadata-task";
      await createAssignedTask(instance, taskId);
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET task_json = json_set(task_json, '$.state', 'RUNNING', '$.version', 2) WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, TENANT_ID, PROJECT_ID,
      );
      const now = NOW + 1;
      const claimOperationId = "claim-integrity-task-metadata-operation";
      const workerAssertion = await claimAssertionFor(WORKER_ID, taskId, claimOperationId, now);
      const result = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion, claimOperationId, leaseMs: 30_000, now,
      });
      expect(result).toEqual({ claimed: false, reason: "LEDGER_INTEGRITY_ERROR" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT task_id FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).toArray()).toHaveLength(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_start_attempts WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);
    });
  });

  it("revalidates Task and Admission Receipt integrity before replaying a committed claim", async () => {
    const ledger = ledgerFor("claim-integrity-replay");
    await runInDurableObject(ledger, async instance => {
      const taskId = "claim-integrity-replay-task";
      await createAssignedTask(instance, taskId);
      const claimOperationId = "claim-integrity-replay-operation";
      const firstNow = NOW + 1;
      const firstAssertion = await claimAssertionFor(WORKER_ID, taskId, claimOperationId, firstNow);
      const first = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: firstAssertion,
        claimOperationId, leaseMs: 30_000, now: firstNow,
      });
      expect(first).toMatchObject({ claimed: true });
      instance.ctx.storage.sql.exec(
        "UPDATE orchestrator_tasks SET input_hash = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        "f".repeat(64), taskId, TENANT_ID, PROJECT_ID,
      );
      const replayNow = firstNow + 1;
      const replayAssertion = await claimAssertionFor(WORKER_ID, taskId, claimOperationId, replayNow);
      const replay = await instance.claimTask({
        taskId, tenantId: TENANT_ID, projectId: PROJECT_ID,
        workerId: WORKER_ID, workerAssertion: replayAssertion,
        claimOperationId, leaseMs: 30_000, now: replayNow,
      });
      expect(replay.claimed).toBe(false);
      expect(["CLAIM_OPERATION_NOT_ACTIVE", "LEDGER_INTEGRITY_ERROR"]).toContain(replay.reason);
      expect(replay).not.toHaveProperty("task");
      expect(replay).not.toHaveProperty("executionPermitJti");
    });
  });
});
