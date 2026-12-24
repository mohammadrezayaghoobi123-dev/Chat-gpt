import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createAgentWorkerAssertion, createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createTaskAdmissionProofs, createTaskWithAdmission } from "./task-admission-test-helper.js";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function task(taskId, now) {
  return {
    taskId,
    tenantId: "tenant-alpha",
    projectId: "project-red",
    executorId: "agent:worker-1",
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

async function createScheduledTask(instance, keySet, { taskId, now, idempotencyKey }) {
  return createTaskWithAdmission(instance, {
    task: task(taskId, now),
    idempotencyKey,
    inputHash: "a".repeat(64),
    now,
    workerKeySet: keySet,
  });
}

async function ownerInput(keySet, { taskId, now, operation, eventId, deliveryId, commentId }) {
  const command = {
    taskId,
    operation,
    reason: "Approved owner clock high-water test",
    eventId,
  };
  const commandHash = await sha256Canonical(command);
  const assertionContext = {
    actorId: "42",
    repositoryId: 123,
    taskId,
    operation,
    deliveryId,
    commentId,
    commandHash,
  };
  return {
    assertion: await createOwnerAssertion(keySet, "test", assertionContext, now),
    assertionContext,
    command,
    bodySha256: "b".repeat(64),
    provenance: {
      eventName: "issue_comment.created",
      repository: "org/repo",
      issueNumber: 7,
      commentCreatedAt: now - 10,
    },
    now,
  };
}

describe("OrchestratorLedger monotonic assertion clock", () => {
  it("reports the current schema version and persists the issuer clock table", async () => {
    const ledger = ledgerFor("clock-highwater-schema");
    await runInDurableObject(ledger, async instance => {
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 33 });
      const tables = instance.ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray().map(row => row.name);
      expect(tables).toContain("orchestrator_ledger_clock");
    });
  });

  it("does not allow a consumed worker JTI to be replayed after retention pruning and clock rollback", async () => {
    const ledger = ledgerFor("worker-clock-rollback-jti-replay");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "f".repeat(64) });
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);

      const firstTask = task("clock-first-task", now);
      const firstProof = await createTaskAdmissionProofs(instance, {
        task: firstTask,
        idempotencyKey: "clock-first-task-key",
        inputHash: "1".repeat(64),
        now,
        workerKeySet: keySet,
      });
      const originalAssertion = firstProof.workerAssertion;
      const first = await instance.createTask({
        task: firstTask,
        idempotencyKey: "clock-first-task-key",
        inputHash: "1".repeat(64),
        now,
        workerId: "orchestrator-runtime",
        workerAssertion: originalAssertion,
        orchestratorAssertion: firstProof.orchestratorAssertion,
        schedulerAssertion: firstProof.proofs.schedulerAssertion,
        directoryReceipt: firstProof.proofs.directoryReceipt,
        admissionGrant: firstProof.admissionGrant,
      });
      expect(first.created).toBe(true);

      const forwardNow = now + 661_000;
      clock.mockReturnValue(forwardNow);
      const forward = await createScheduledTask(instance, keySet, {
        taskId: "clock-forward-task",
        now: forwardNow,
        idempotencyKey: "clock-forward-task-key",
      });
      expect(forward.created).toBe(true);

      const rolledBackNow = now + 10_000;
      clock.mockReturnValue(rolledBackNow);
      const replayTask = task("clock-replayed-task", rolledBackNow);
      const replayProof = await createTaskAdmissionProofs(instance, {
        task: replayTask,
        idempotencyKey: "clock-replayed-task-key",
        inputHash: "3".repeat(64),
        now: rolledBackNow,
        workerKeySet: keySet,
      });
      const replay = await instance.createTask({
        task: replayTask,
        idempotencyKey: "clock-replayed-task-key",
        inputHash: "3".repeat(64),
        now: rolledBackNow,
        workerId: "orchestrator-runtime",
        workerAssertion: originalAssertion,
        orchestratorAssertion: replayProof.orchestratorAssertion,
        schedulerAssertion: replayProof.proofs.schedulerAssertion,
        directoryReceipt: replayProof.proofs.directoryReceipt,
        admissionGrant: replayProof.admissionGrant,
      });
      expect(replay).toMatchObject({
        created: false,
        reason: "AUTHENTICATED_WORKER_REQUIRED",
      });

      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id = ?",
        "clock-replayed-task",
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:orchestrator-runtime",
      ).one().last_seen_ms).toBe(forwardNow);
      clock.mockRestore();
    });
  });

  it("retains another issuer's consumed JTI when the scheduler clock advances and prunes its own rows", async () => {
    const ledger = ledgerFor("issuer-scoped-jti-retention");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "f".repeat(64) });
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = keySet;
      await createScheduledTask(instance, keySet, {
        taskId: "issuer-retention-anchor",
        now,
        idempotencyKey: "issuer-retention-anchor-key",
      });

      const workerAssertion = await createAgentWorkerAssertion(keySet, "test", {
        subject: "worker-b",
        operation: "appendAuditEvent",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        taskId: "issuer-retention-anchor",
        nowMs: now,
      });
      const firstAudit = await instance.appendAuditEvent({
        eventId: "worker-b-first-audit",
        taskId: "issuer-retention-anchor",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        actor: { id: "worker-b", role: "agent" },
        workerId: "worker-b",
        workerAssertion,
        eventType: "TASK_NOTE",
        details: { note: "first worker-b use" },
        now,
      });
      expect(firstAudit.appended).toBe(true);

      const forwardNow = now + 661_000;
      await createScheduledTask(instance, keySet, {
        taskId: "issuer-retention-forward",
        now: forwardNow,
        idempotencyKey: "issuer-retention-forward-key",
      });

      const replay = await instance.appendAuditEvent({
        eventId: "worker-b-replayed-audit",
        taskId: "issuer-retention-anchor",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        actor: { id: "worker-b", role: "agent" },
        workerId: "worker-b",
        workerAssertion,
        eventType: "TASK_NOTE",
        details: { note: "replayed after scheduler retention cleanup" },
        now: now + 10_000,
      });
      expect(replay).toMatchObject({
        appended: false,
        reason: "AUTHENTICATED_ACTOR_REQUIRED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events WHERE event_id = ?",
        "worker-b-replayed-audit",
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ?",
        "worker-b",
      ).one().count).toBe(1);
    });
  });

  it("uses the high-water timestamp for a request inside the tolerated five-second skew", async () => {
    const ledger = ledgerFor("worker-clock-tolerated-skew-effective-time");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_400;
      const keySet = JSON.stringify({ test: "d".repeat(64) });
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      await createScheduledTask(instance, keySet, {
        taskId: "clock-skew-anchor",
        now,
        idempotencyKey: "clock-skew-anchor-key",
      });

      const rolledBackNow = now - 4_000;
      clock.mockReturnValue(rolledBackNow);
      const result = await createTaskWithAdmission(instance, {
        task: task("clock-skew-accepted-task", rolledBackNow),
        idempotencyKey: "clock-skew-accepted-task-key",
        inputHash: "4".repeat(64),
        now: rolledBackNow,
        workerKeySet: keySet,
      });
      expect(result.created).toBe(true);
      const consumed = instance.ctx.storage.sql.exec(
        "SELECT consumed_at FROM orchestrator_consumed_assertions WHERE subject = ? ORDER BY consumed_at DESC LIMIT 1",
        "orchestrator-runtime",
      ).one();
      expect(consumed.consumed_at).toBe(Math.floor(now / 1000));
      clock.mockRestore();
    });
  });

  it("does not let invalid owner assertions advance the Owner clock and rejects a later rollback", async () => {
    const ledger = ledgerFor("owner-clock-rollback-highwater");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "e".repeat(64) });
      instance.env.LEDGER_OWNER_ASSERTION_KEYS = keySet;
      instance.env.GITHUB_WEBHOOK_OWNER_ID = "42";
      instance.env.GITHUB_WEBHOOK_REPOSITORY_ID = "123";
      instance.env.GITHUB_WEBHOOK_REPOSITORY = "org/repo";
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = JSON.stringify({ test: "f".repeat(64) });

      await createScheduledTask(instance, instance.env.LEDGER_WORKER_ASSERTION_KEYS, {
        taskId: "owner-clock-task",
        now,
        idempotencyKey: "owner-clock-task-key",
      });

      const invalid = await ownerInput(keySet, {
        taskId: "owner-clock-task",
        now: now + 120_000,
        operation: "quarantine",
        eventId: "owner-invalid-clock-event",
        deliveryId: "owner-invalid-clock-delivery",
        commentId: "100000001",
      });
      invalid.assertion = "invalid-owner-assertion";
      expect(await instance.executeOwnerCommand(invalid)).toMatchObject({
        applied: false,
        reason: "OWNER_ASSERTION_REJECTED",
      });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_ledger_clock WHERE clock_domain = 'owner'",
      ).one().count).toBe(0);

      const forwardNow = now + 12_000;
      const forward = await instance.executeOwnerCommand(await ownerInput(keySet, {
        taskId: "owner-clock-task",
        now: forwardNow,
        operation: "quarantine",
        eventId: "owner-forward-clock-event",
        deliveryId: "owner-forward-clock-delivery",
        commentId: "100000002",
      }));
      expect(forward).toMatchObject({ applied: true, operation: "quarantine" });

      const rolledBack = await instance.executeOwnerCommand(await ownerInput(keySet, {
        taskId: "owner-clock-task",
        now: now + 4_000,
        operation: "release",
        eventId: "owner-rollback-clock-event",
        deliveryId: "owner-rollback-clock-delivery",
        commentId: "100000003",
      }));
      expect(rolledBack).toMatchObject({
        applied: false,
        reason: "LEDGER_CLOCK_ROLLBACK",
      });
      expect(instance.getTask({ taskId: "owner-clock-task", tenantId: "tenant-alpha", projectId: "project-red" }))
        .toMatchObject({ state: "QUARANTINED", version: 2 });
      expect(instance.ctx.storage.sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = 'owner'",
      ).one().last_seen_ms).toBe(forwardNow);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_owner_command_receipts WHERE task_id = ?",
        "owner-clock-task",
      ).one().count).toBe(1);
    });
  });
});


describe("OrchestratorLedger signed worker clock-skew boundaries", () => {
  it("accepts exactly five seconds of issue/expiry skew and rejects anything beyond it", async () => {
    const now = 1_800_000_000_000;
    const cases = [
      {
        taskId: "clock-issued-six-seconds-future",
        deltaMs: -6_000,
        expectedCreated: false,
      },
      {
        taskId: "clock-issued-five-seconds-future",
        deltaMs: -5_000,
        expectedCreated: true,
      },
      {
        taskId: "clock-expiry-five-seconds-past",
        deltaMs: 65_000,
        expectedCreated: true,
      },
      {
        taskId: "clock-expiry-six-seconds-past",
        deltaMs: 66_000,
        expectedCreated: false,
      },
    ];

    for (const scenario of cases) {
      const ledger = ledgerFor("signed-worker-clock-boundary-" + scenario.taskId);
      await runInDurableObject(ledger, async instance => {
        const keySet = JSON.stringify({ test: "f".repeat(64) });
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        const requestNow = now + scenario.deltaMs;
        const taskInput = task(scenario.taskId, requestNow);
        const proofs = await createTaskAdmissionProofs(instance, {
          task: taskInput,
          idempotencyKey: "key-" + scenario.taskId,
          inputHash: "f".repeat(64),
          now,
          workerKeySet: keySet,
          runtimeAssertionNow: requestNow,
        });
        clock.mockReturnValue(requestNow);
        const result = await instance.createTask({
          task: taskInput,
          idempotencyKey: "key-" + scenario.taskId,
          inputHash: "f".repeat(64),
          now: requestNow,
          workerId: "orchestrator-runtime",
          workerAssertion: proofs.workerAssertion,
          orchestratorAssertion: proofs.orchestratorAssertion,
          schedulerAssertion: proofs.proofs.schedulerAssertion,
          directoryReceipt: proofs.proofs.directoryReceipt,
          admissionGrant: proofs.admissionGrant,
        });

        if (scenario.expectedCreated) {
          expect(result).toMatchObject({ created: true });
        } else {
          expect(result).toMatchObject({
            created: false,
            reason: "AUTHENTICATED_WORKER_REQUIRED",
          });
        }

        const sql = instance.ctx.storage.sql;
        expect(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_tasks WHERE task_id = ?",
          scenario.taskId,
        ).one().count).toBe(scenario.expectedCreated ? 1 : 0);
        expect(sql.exec(
          "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = ?",
          "orchestrator-runtime",
        ).one().count).toBe(scenario.expectedCreated ? 1 : 0);
        clock.mockRestore();
      });
    }
  });
});
