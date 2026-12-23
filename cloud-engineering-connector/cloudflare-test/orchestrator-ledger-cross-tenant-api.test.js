import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAgentWorkerAssertion, createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { claimLedgerTask, createLedgerTaskRecord, createLedgerWorkerAssertion, createScheduledLedgerTask, createScheduledTaskRecord, createTaskLedgerAssertion,
  TEST_ORCHESTRATOR_PUBLIC_KEYS
} from "./orchestrator-ledger-test-helpers.js";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function seedTaskAndLease(instance, task, now, idempotencyKey) {
  const sql = instance.ctx.storage.sql;
  sql.exec(
    "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    task.taskId, idempotencyKey, "d".repeat(64), task.state, task.version,
    JSON.stringify(task), task.createdAt, task.updatedAt, task.tenantId, task.projectId,
  );
  sql.exec(
    "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, ?)",
    task.taskId, "worker-a", now + 10_000, now - 40, task.tenantId, task.projectId,
  );
  return sql;
}


async function createAgentMutationFixture(instance, { taskId, keyCharacter, operation, state = "RUNNING", agentRound = 0 }) {
  const now = Date.now();
  const keySet = JSON.stringify({ test: keyCharacter.repeat(64) });
  instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
  const task = createLedgerTaskRecord({
    taskId, tenantId: "tenant-alpha", projectId: "project-red", executorId: "worker-a",
    state, version: 1, createdAt: now - 100, updatedAt: now - 50, agentRound,
  });
  const sql = seedTaskAndLease(instance, task, now, taskId + "-idem");
  const agentAssertion = await createAgentWorkerAssertion(keySet, "test", {
    subject: "worker-a", operation, tenantId: task.tenantId, projectId: task.projectId,
    taskId: task.taskId, nowMs: now,
  });
  return { now, task, sql, agentAssertion };
}

describe("OrchestratorLedger cross-tenant API isolation", () => {
  it("rejects an agent capability replayed against a different tenant/project before storage access", async () => {
    const ledger = ledgerFor("agent-capability-scope-replay");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "7".repeat(64) });
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const token = await createAgentWorkerAssertion(keySet, "test", {
        subject: "worker-a",
        operation: "renewLease",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        taskId: "task-alpha",
        nowMs: now,
      });
      const result = await instance.renewLease({
        taskId: "task-alpha",
        tenantId: "tenant-beta",
        projectId: "project-blue",
        workerId: "worker-a",
        workerAssertion: token,
        leaseGeneration: 1,
        leaseMs: 5_000,
        now,
      });
      expect(result).toMatchObject({
        renewed: false,
        reason: "ORCHESTRATOR_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_leases",
      ).one().count).toBe(0);
    });
  });

  it("rejects foreign-scope task mutations and does not alter the owning tenant's rows", async () => {
    const ledger = ledgerFor("cross-tenant-task-api-isolation");
    await runInDurableObject(ledger, async instance => {
      const now = Date.now();
      const keyHex = "c".repeat(64);
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const task = createLedgerTaskRecord({
        taskId: "tenant-alpha-task",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        executorId: "worker-a",
        agentRound: 0,
        state: "SCHEDULED",
        version: 1,
        createdAt: now - 100,
        updatedAt: now - 50,
      });
      const sql = seedTaskAndLease(instance, task, now, "tenant-alpha-idem");

      const assertion = async operation => createLedgerWorkerAssertion(
        JSON.stringify({ test: keyHex }), "test", {
          subject: "worker-a", operation, tenantId: "tenant-beta",
          projectId: "project-blue", taskId: task.taskId, nowMs: now,
        },
      );
      const messageInputHash = "e".repeat(64);
      const messageId = "foreign-scope-message";
      const messageEnvelope = {
        protocolVersion: 1,
        messageId,
        taskId: task.taskId,
        correlationId: "foreign-scope-correlation",
        senderId: "worker-a",
        recipientId: "worker-b",
        type: "PROGRESS",
        createdAt: now - 20,
        expiresAt: now + 5_000,
        scopeRef: {
          repository: "org/repo",
          baseBranch: "main",
          targetBranch: "feature/foreign-scope",
          allowedPaths: ["src/**"],
        },
        inputHash: messageInputHash,
        evidenceRefs: [],
        payload: { progress: "must not cross tenant" },
      };
      const [transition, claim, advance, renew, release, enqueue, audit, message] = await Promise.all([
        instance.transitionTask({
          taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          expectedVersion: 1, expectedState: "SCHEDULED", nextState: "RUNNING",
          actor: { id: "worker-a", role: "agent" }, workerId: "worker-a",
          workerAssertion: await assertion("transitionTask"), leaseGeneration: 1, now,
        }),
        instance.claimTask({
          taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          workerId: "worker-a", workerAssertion: await assertion("claimTask"),
          leaseMs: 5_000, now,
        }),
        instance.advanceAgentRound({
          taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          expectedVersion: 1, expectedRound: 0, nextRound: 1, workerId: "worker-a",
          workerAssertion: await assertion("advanceAgentRound"), leaseGeneration: 1, now,
        }),
        instance.renewLease({
          taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          workerId: "worker-a", workerAssertion: await assertion("renewLease"),
          leaseGeneration: 1, leaseMs: 5_000, now,
        }),
        instance.releaseLease({
          taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          workerId: "worker-a", workerAssertion: await assertion("releaseLease"),
          leaseGeneration: 1, now,
        }),
        instance.enqueueOutbox({
          eventId: "foreign-event", idempotencyKey: "foreign-outbox-idem",
          taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          eventType: "task.created", payload: { taskId: task.taskId, version: 1 },
          workerId: "worker-a", workerAssertion: await assertion("enqueueOutbox"), now,
        }),
        instance.appendAuditEvent({
          eventId: "foreign-audit", taskId: task.taskId,
          tenantId: "tenant-beta", projectId: "project-blue",
          actor: { id: "worker-a", role: "agent" }, workerId: "worker-a",
          workerAssertion: await assertion("appendAuditEvent"),
          eventType: "TASK_NOTE", details: { note: "must not cross tenant" }, now,
        }),
        instance.recordMessage({
          messageId, taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
          inputHash: messageInputHash, envelope: messageEnvelope, workerId: "worker-a",
          workerAssertion: await assertion("recordMessage"), now,
        }),
      ]);

      const fallbackClaim = await instance.claimTask({
        workerId: "worker-a",
        workerAssertion: await createLedgerWorkerAssertion(
          JSON.stringify({ test: keyHex }), "test", {
            subject: "worker-a",
            operation: "claimTask",
            tenantId: "tenant-beta",
            projectId: "project-blue",
            taskId: null,
            nowMs: now,
          },
        ),
        leaseMs: 5_000,
        now,
        tenantId: "tenant-beta",
        projectId: "project-blue",
      });
      expect(fallbackClaim).toMatchObject({ claimed: false, reason: "NO_TASK_AVAILABLE" });

      expect(instance.getTask({
        taskId: task.taskId, tenantId: "tenant-alpha", projectId: "project-red",
      })).toMatchObject({ taskId: task.taskId, tenantId: "tenant-alpha", projectId: "project-red" });
      expect(instance.getTask({
        taskId: task.taskId, tenantId: "tenant-beta", projectId: "project-blue",
      })).toBeNull();
      expect(instance.getTask({
        taskId: task.taskId, tenantId: "tenant-alpha",
      })).toBeNull();

      expect(transition.reason).toBe("NOT_FOUND");
      expect(claim.claimed).toBe(false);
      expect(claim.reason).toBe("NO_TASK_AVAILABLE");
      expect(advance.reason).toBe("NOT_FOUND");
      expect(renew.renewed).toBe(false);
      expect(release.released).toBe(false);
      expect(enqueue.reason).toBe("TASK_NOT_FOUND");
      expect(audit.reason).toBe("TASK_NOT_FOUND");
      expect(message.reason).toBe("TASK_NOT_FOUND");

      const storedTask = sql.exec("SELECT state, version, tenant_id, project_id FROM orchestrator_tasks WHERE task_id = ?", task.taskId).one();
      expect(storedTask).toEqual({
        state: "SCHEDULED", version: 1, tenant_id: "tenant-alpha", project_id: "project-red",
      });
      const storedLease = sql.exec("SELECT worker_id, lease_generation, lease_until, tenant_id, project_id FROM orchestrator_execution_leases WHERE task_id = ?", task.taskId).one();
      expect(storedLease).toEqual({
        worker_id: "worker-a", lease_generation: 1, lease_until: now + 10_000,
        tenant_id: "tenant-alpha", project_id: "project-red",
      });
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_events").one().count).toBe(0);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_audit_events").one().count).toBe(0);
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_processed_messages").one().count).toBe(0);
    });
  });
  it("denies a correctly scoped Agent assertion before any lease renewal", async () => {
    const ledger = ledgerFor("agent-cannot-renew-ledger-lease");
    await runInDurableObject(ledger, async instance => {
      const now = Date.now();
      const keySet = JSON.stringify({ test: "7".repeat(64) });
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const task = {
        taskId: "authority-boundary-task",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        executorId: "worker-a",
        agentRound: 0,
        state: "RUNNING",
        version: 1,
        createdAt: now - 100,
        updatedAt: now - 50,
      };
      const sql = seedTaskAndLease(instance, task, now, "authority-boundary-idem");
      const assertion = await createAgentWorkerAssertion(keySet, "test", {
        subject: "worker-a",
        operation: "renewLease",
        tenantId: task.tenantId,
        projectId: task.projectId,
        taskId: task.taskId,
        nowMs: now,
      });
      const result = await instance.renewLease({
        taskId: task.taskId,
        tenantId: task.tenantId,
        projectId: task.projectId,
        workerId: "worker-a",
        workerAssertion: assertion,
        leaseGeneration: 1,
        leaseMs: 20_000,
        now,
      });
      expect(result).toMatchObject({ renewed: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        task.taskId,
      ).one()).toEqual({
        worker_id: "worker-a",
        lease_generation: 1,
        lease_until: now + 10_000,
      });
    });
  });

  it("denies an Agent assertion from enqueuing an Outbox event", async () => {
    const ledger = ledgerFor("agent-cannot-enqueue-outbox-event");
    await runInDurableObject(ledger, async instance => {
      const { now, task, sql, agentAssertion } = await createAgentMutationFixture(instance, {
        taskId: "outbox-authority-task", keyCharacter: "b", operation: "enqueueOutbox", state: "SCHEDULED",
      });
      const result = await instance.enqueueOutbox({
        eventId: "agent-created-outbox-event", idempotencyKey: "agent-created-outbox-idem",
        taskId: task.taskId, tenantId: task.tenantId, projectId: task.projectId,
        eventType: "task.created", payload: { taskId: task.taskId, version: 1 },
        workerId: "worker-a", workerAssertion: agentAssertion, now,
      });
      expect(result).toEqual({ enqueued: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_events").one().count).toBe(0);
    });
  });

  it("denies an Agent assertion from advancing the Task agent round", async () => {
    const ledger = ledgerFor("agent-cannot-advance-task-round");
    await runInDurableObject(ledger, async instance => {
      const { now, task, sql, agentAssertion } = await createAgentMutationFixture(instance, {
        taskId: "round-authority-task", keyCharacter: "a", operation: "advanceAgentRound",
      });
      const result = await instance.advanceAgentRound({
        taskId: task.taskId, tenantId: task.tenantId, projectId: task.projectId,
        expectedVersion: 1, expectedRound: 0, nextRound: 1, workerId: "worker-a",
        workerAssertion: agentAssertion, leaseGeneration: 1, now,
      });
      expect(result).toEqual({ advanced: false, reason: "ORCHESTRATOR_REQUIRED" });
      const stored = sql.exec("SELECT state, version, task_json FROM orchestrator_tasks WHERE task_id = ?", task.taskId).one();
      expect(stored).toMatchObject({ state: "RUNNING", version: 1 });
      expect(JSON.parse(stored.task_json).agentRound).toBe(0);
    });
  });

  it("denies an Agent assertion from releasing an execution Lease", async () => {
    const ledger = ledgerFor("agent-cannot-release-ledger-lease");
    await runInDurableObject(ledger, async instance => {
      const { now, task, sql, agentAssertion } = await createAgentMutationFixture(instance, {
        taskId: "release-authority-task", keyCharacter: "9", operation: "releaseLease",
      });
      const result = await instance.releaseLease({
        taskId: task.taskId, tenantId: task.tenantId, projectId: task.projectId,
        workerId: "worker-a", workerAssertion: agentAssertion, leaseGeneration: 1, now,
      });
      expect(result).toEqual({ released: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(sql.exec(
        "SELECT worker_id, lease_generation, lease_until FROM orchestrator_execution_leases WHERE task_id = ?",
        task.taskId,
      ).one()).toEqual({ worker_id: "worker-a", lease_generation: 1, lease_until: now + 10_000 });
    });
  });

  it("denies Agent authority from creating an execution Lease", async () => {
    const ledger = ledgerFor("agent-cannot-claim-ledger-task");
    await runInDurableObject(ledger, async instance => {
      const now = Date.now();
      const keySet = JSON.stringify({ test: "8".repeat(64) });
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const task = createScheduledTaskRecord({
        taskId: "claim-authority-task",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        executorId: "worker-a",
        now,
      });
      expect(await createScheduledLedgerTask(instance, {
        keySet,
        activeKid: "test",
        task,
        idempotencyKey: "claim-authority-idem",
        inputHash: "e".repeat(64),
        now,
      })).toMatchObject({ created: true });

      const agentAssertion = await createAgentWorkerAssertion(keySet, "test", {
        subject: "worker-a",
        operation: "claimTask",
        tenantId: task.tenantId,
        projectId: task.projectId,
        taskId: task.taskId,
        nowMs: now + 1,
      });
      const result = await claimLedgerTask(instance, {
        task,
        workerId: "worker-a",
        workerAssertion: agentAssertion,
        leaseMs: 10_000,
        now: now + 1,
      });
      expect(result).toEqual({ claimed: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_leases WHERE task_id = ?",
        task.taskId,
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_claim_candidates WHERE task_id = ?",
        task.taskId,
      ).one().count).toBe(1);
      const orchestratorAssertion = await createTaskLedgerAssertion(keySet, "test", task, "claimTask", now + 2);
      const claimed = await claimLedgerTask(instance, {
        task,
        workerId: "worker-a",
        workerAssertion: orchestratorAssertion,
        leaseMs: 10_000,
        now: now + 2,
      });
      expect(claimed).toMatchObject({ claimed: true, leaseGeneration: 1, workerId: "worker-a" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_leases WHERE task_id = ?",
        task.taskId,
      ).one().count).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_claim_candidates WHERE task_id = ?",
        task.taskId,
      ).one().count).toBe(0);
    });
  });


  it("denies Agent authority from transitioning a Task", async () => {
    const ledger = ledgerFor("agent-cannot-transition-ledger-task");
    await runInDurableObject(ledger, async instance => {
      const { now, task, sql, agentAssertion } = await createAgentMutationFixture(instance, {
        taskId: "transition-authority-task", keyCharacter: "d", operation: "transitionTask",
      });
      const result = await instance.transitionTask({
        taskId: task.taskId, tenantId: task.tenantId, projectId: task.projectId,
        expectedVersion: 1, expectedState: "RUNNING", nextState: "VERIFYING",
        actor: { id: "worker-a", role: "agent" }, workerId: "worker-a",
        workerAssertion: agentAssertion, leaseGeneration: 1, now,
      });
      expect(result).toEqual({ updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" });
      expect(sql.exec("SELECT state, version FROM orchestrator_tasks WHERE task_id = ?", task.taskId).one())
        .toEqual({ state: "RUNNING", version: 1 });
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_audit_events").one().count).toBe(0);
    });
  });

  it("denies Agent authority from recording a Task message", async () => {
    const ledger = ledgerFor("agent-cannot-record-ledger-message");
    await runInDurableObject(ledger, async instance => {
      const { now, task, sql, agentAssertion } = await createAgentMutationFixture(instance, {
        taskId: "message-authority-task", keyCharacter: "e", operation: "recordMessage",
      });
      const messageId = "agent-message-authority-denial";
      const inputHash = "a".repeat(64);
      const envelope = {
        protocolVersion: 1, messageId, taskId: task.taskId,
        correlationId: "message-authority-correlation", senderId: "worker-a",
        recipientId: "worker-b", type: "PROGRESS",
        createdAt: now - 20, expiresAt: now + 5_000,
        scopeRef: { repository: "org/repo", baseBranch: "main", targetBranch: "feature/agent-denied", allowedPaths: ["src/**"] },
        inputHash, evidenceRefs: [], payload: { progress: "must not be recorded" },
      };
      const result = await instance.recordMessage({
        messageId, taskId: task.taskId, tenantId: task.tenantId, projectId: task.projectId,
        inputHash, envelope, workerId: "worker-a", workerAssertion: agentAssertion, now,
      });
      expect(result).toEqual({ accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" });
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_processed_messages").one().count).toBe(0);
    });
  });

  it("denies Agent authority from appending a Task audit event", async () => {
    const ledger = ledgerFor("agent-cannot-append-ledger-audit");
    await runInDurableObject(ledger, async instance => {
      const { now, task, sql, agentAssertion } = await createAgentMutationFixture(instance, {
        taskId: "audit-authority-task", keyCharacter: "f", operation: "appendAuditEvent",
      });
      const result = await instance.appendAuditEvent({
        eventId: "agent-audit-authority-denial", taskId: task.taskId,
        tenantId: task.tenantId, projectId: task.projectId,
        actor: { id: "worker-a", role: "agent" }, workerId: "worker-a",
        workerAssertion: agentAssertion, eventType: "TASK_NOTE",
        details: { note: "must not be appended" }, now,
      });
      expect(result).toEqual({ appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" });
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_audit_events").one().count).toBe(0);
    });
  });


  it("denies a scheduler-only capability from creating a Task outside the Orchestrator Runtime", async () => {
    const ledger = ledgerFor("scheduler-cannot-write-task-ledger");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "c".repeat(64) });
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const task = createScheduledTaskRecord({
        taskId: "scheduler-direct-write-denied",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        executorId: "worker-a",
        now,
      });
      const schedulerAssertion = await createScheduledWorkerAssertion(keySet, "test", {
        subject: "orchestrator-scheduler",
        role: "system",
        operation: "createTask",
        nowMs: now,
      });
      const result = await instance.createTask({
        task,
        idempotencyKey: "scheduler-direct-write-denied-idem",
        inputHash: "b".repeat(64),
        now,
        workerId: "orchestrator-scheduler",
        workerAssertion: schedulerAssertion,
      });
      expect(result).toEqual({ created: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id = ?",
        task.taskId,
      ).one().count).toBe(0);
    });
  });

});
