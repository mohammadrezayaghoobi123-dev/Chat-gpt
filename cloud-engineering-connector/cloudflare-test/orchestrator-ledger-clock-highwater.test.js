import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { sha256Canonical } from "../orchestrator-protocol.js";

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
  const assertion = await createScheduledWorkerAssertion(keySet, "test", {
    subject: "orchestrator-scheduler",
    role: "system",
    operation: "createTask",
    nowMs: now,
  });
  return instance.createTask({
    task: task(taskId, now),
    idempotencyKey,
    inputHash: "a".repeat(64),
    now,
    workerId: "orchestrator-scheduler",
    workerAssertion: assertion,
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
  it("reports schema version 13 and persists the issuer clock table", async () => {
    const ledger = ledgerFor("clock-highwater-schema");
    await runInDurableObject(ledger, async instance => {
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 13 });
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
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = keySet;

      const originalAssertion = await createScheduledWorkerAssertion(keySet, "test", {
        subject: "orchestrator-scheduler",
        role: "system",
        operation: "createTask",
        nowMs: now,
      });
      const first = await instance.createTask({
        task: task("clock-first-task", now),
        idempotencyKey: "clock-first-task-key",
        inputHash: "1".repeat(64),
        now,
        workerId: "orchestrator-scheduler",
        workerAssertion: originalAssertion,
      });
      expect(first.created).toBe(true);

      const forwardNow = now + 661_000;
      const forward = await createScheduledTask(instance, keySet, {
        taskId: "clock-forward-task",
        now: forwardNow,
        idempotencyKey: "clock-forward-task-key",
      });
      expect(forward.created).toBe(true);

      const rolledBackNow = now + 10_000;
      const replay = await instance.createTask({
        task: task("clock-replayed-task", rolledBackNow),
        idempotencyKey: "clock-replayed-task-key",
        inputHash: "3".repeat(64),
        now: rolledBackNow,
        workerId: "orchestrator-scheduler",
        workerAssertion: originalAssertion,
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
        "worker:orchestrator-scheduler",
      ).one().last_seen_ms).toBe(forwardNow);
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
