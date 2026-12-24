import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createLedgerWorkerAssertion, createOrchestratorTaskCreationAssertion,
  TEST_ORCHESTRATOR_PUBLIC_KEYS,
  TEST_ORCHESTRATOR_PRIVATE_KEYS
} from "./orchestrator-ledger-test-helpers.js";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { createOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createScheduledTaskRecord } from "./orchestrator-ledger-test-helpers.js";

const WORKER_KEYS = JSON.stringify({ test: "f".repeat(64) });

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function task(taskId, now) {
  return createScheduledTaskRecord({
    taskId, tenantId: "tenant-alpha", projectId: "project-red", executorId: "agent:worker-1", now,
  });
}

async function createScheduledTask(instance, keySet, { taskId, now, idempotencyKey }) {
  const scheduledTask = task(taskId, now);
  const { workerAssertion, admissionGrant } = await createOrchestratorTaskCreationAssertion(keySet, "test", scheduledTask, now, "orchestrator-scheduler", { idempotencyKey, inputHash: "a".repeat(64) });
  return instance.createTask({
    task: scheduledTask,
    idempotencyKey,
    inputHash: "a".repeat(64),
    now,
    workerId: "orchestrator-scheduler",
    workerAssertion,\n    admissionGrant,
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
  const workerAssertion = await createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, "test", {
    subject: "orchestrator-runtime",
    operation: "executeOwnerCommand",
    tenantId: "tenant-alpha",
    projectId: "project-red",
    taskId,
    actorId: assertionContext.actorId,
    nowMs: now,
  });
  return {
    assertion: await createOwnerAssertion(keySet, "test", assertionContext, now),
    assertionContext,
    command,
    workerAssertion,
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
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 15 });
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
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;

      const firstTask = task("clock-first-task", now);
      const { workerAssertion: originalAssertion,\n        admissionGrant: originalAdmissionGrant, admissionGrant: originalAdmissionGrant } = await createOrchestratorTaskCreationAssertion(keySet, "test", firstTask, now, "orchestrator-scheduler", { idempotencyKey: "clock-first-task-key", inputHash: "1".repeat(64) });
      const first = await instance.createTask({
        task: firstTask,
        idempotencyKey: "clock-first-task-key",
        inputHash: "1".repeat(64),
        now,
        workerId: "orchestrator-scheduler",
        workerAssertion: originalAssertion,
        admissionGrant: originalAdmissionGrant,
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
        task: firstTask,
        idempotencyKey: "clock-first-task-key",
        inputHash: "1".repeat(64),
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
        "worker:orchestrator-runtime",
      ).one().last_seen_ms).toBe(forwardNow);
    });
  });

  it("retains another issuer's consumed JTI when the scheduler clock advances and prunes its own rows", async () => {
    const ledger = ledgerFor("issuer-scoped-jti-retention");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "f".repeat(64) });
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      await createScheduledTask(instance, keySet, {
        taskId: "issuer-retention-anchor",
        now,
        idempotencyKey: "issuer-retention-anchor-key",
      });

      const workerAssertion = await createLedgerWorkerAssertion(keySet, "test", {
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
        "orchestrator-runtime",
      ).one().count).toBe(1);
    });
  });

  it("uses the high-water timestamp for a request inside the tolerated five-second skew", async () => {
    const ledger = ledgerFor("worker-clock-tolerated-skew-effective-time");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_400;
      const keySet = JSON.stringify({ test: "d".repeat(64) });
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      await createScheduledTask(instance, keySet, {
        taskId: "clock-skew-anchor",
        now,
        idempotencyKey: "clock-skew-anchor-key",
      });

      const rolledBackNow = now - 4_000;
      const skewTask = task("clock-skew-accepted-task", rolledBackNow);
      const { workerAssertion: assertion,\n        admissionGrant, admissionGrant } = await createOrchestratorTaskCreationAssertion(keySet, "test", skewTask, rolledBackNow, "orchestrator-scheduler", { idempotencyKey: "clock-skew-accepted-task-key", inputHash: "4".repeat(64) });
      const result = await instance.createTask({
        task: skewTask,
        idempotencyKey: "clock-skew-accepted-task-key",
        inputHash: "4".repeat(64),
        now: rolledBackNow,
        workerId: "orchestrator-scheduler",
        workerAssertion: assertion,
        admissionGrant,
      });
      expect(result.created).toBe(true);
      const consumed = instance.ctx.storage.sql.exec(
        "SELECT consumed_at FROM orchestrator_consumed_assertions WHERE subject = ? ORDER BY consumed_at DESC LIMIT 1",
        "orchestrator-runtime",
      ).one();
      expect(consumed.consumed_at).toBe(Math.floor(now / 1000));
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
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;

      await createScheduledTask(instance, TEST_ORCHESTRATOR_PRIVATE_KEYS, {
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
        reason: "AUTHENTICATED_WORKER_REQUIRED",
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
        instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
        const requestNow = now + scenario.deltaMs;
        const scenarioTask = task(scenario.taskId, requestNow);
        const { workerAssertion, admissionGrant } = await createOrchestratorTaskCreationAssertion(keySet, "test", scenarioTask, now, "orchestrator-scheduler", { idempotencyKey: "key-" + scenario.taskId, inputHash: "f".repeat(64) });

        const result = await instance.createTask({
          task: scenarioTask,
          idempotencyKey: "key-" + scenario.taskId,
          inputHash: "f".repeat(64),
          now: requestNow,
          workerId: "orchestrator-scheduler",
          workerAssertion,
          admissionGrant,
        });

        if (scenario.expectedCreated) {
          expect(result).toMatchObject({ created: true });
        } else {
          expect(result).toMatchObject({
            created: false,
            reason: "ORCHESTRATOR_REQUIRED",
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
      });
    }
  });
});
