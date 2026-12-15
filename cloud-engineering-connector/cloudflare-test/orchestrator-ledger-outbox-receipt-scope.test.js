import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

describe("OrchestratorLedger outbox receipt tenant/project binding", () => {
  it("does not accept a task version from a different tenant/project than the source outbox event", async () => {
    const ledger = ledgerFor("outbox-receipt-cross-tenant-task-binding");
    await runInDurableObject(ledger, async instance => {
      const now = 1_800_000_000_000;
      const keySet = JSON.stringify({ test: "a".repeat(64) });
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = keySet;
      const publisherAssertion = await createScheduledWorkerAssertion(keySet, "test", {
        subject: "orchestrator-outbox-publisher",
        role: "publisher",
        operation: "claimOutbox",
        nowMs: now,
      });
      const assertion = await createScheduledWorkerAssertion(keySet, "test", {
        subject: "orchestrator-outbox-consumer",
        role: "consumer",
        operation: "recordOutboxReceipt",
        nowMs: now,
        eventId: "receipt-scope-event",
        eventType: "task.created",
        idempotencyKey: "receipt-scope-idem",
        taskId: "receipt-scope-task",
        tenantId: "tenant-beta",
        projectId: "project-blue",
        leaseGeneration: 1,
        createdAt: now - 4,
        schemaVersion: 1,
        envelopeSha256: "b".repeat(64),
      });
      const sql = instance.ctx.storage.sql;
      const task = {
        taskId: "receipt-scope-task",
        tenantId: "tenant-alpha",
        projectId: "project-red",
        state: "SCHEDULED",
        version: 3,
        createdAt: now - 10,
        updatedAt: now - 5,
      };
      const payload = { taskId: task.taskId, version: 3 };
      const payloadJson = JSON.stringify(payload);
      const eventId = "receipt-scope-event";
      const eventType = "task.created";
      const idempotencyKey = "receipt-scope-idem";
      const createdAt = now - 4;
      const admitted = await createTaskWithAdmission(instance, {
        task,
        idempotencyKey: "task-scope-idem",
        inputHash: "a".repeat(64),
        now,
        workerKeySet: keySet,
      });
      expect(admitted.created).toBe(true);
      sql.exec(
        "UPDATE orchestrator_outbox_events SET retry_state = 'DEAD_LETTER', last_error_code = 'TEST_FIXTURE_ISOLATION', dead_lettered_at = ?, updated_at = ? WHERE task_id = ? AND event_type = 'task.admitted'",
        now, now, task.taskId,
      );
      sql.exec(
        "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, 0, 0, ?, ?, ?, ?)",
        eventId, idempotencyKey, task.taskId, eventType, payloadJson, createdAt, createdAt,
        "tenant-beta", "project-blue",
      );

      const claimed = await instance.claimOutbox({
        workerId: "orchestrator-outbox-publisher",
        workerAssertion: publisherAssertion,
        leaseMs: 5_000,
        now,
      });
      // A malformed cross-tenant Outbox row cannot be claimed even when
      // its Task has a valid Receipt for a different tenant/project.
      expect(claimed).toEqual({ claimed: false, reason: "NO_OUTBOX_AVAILABLE" });

      const result = await instance.recordOutboxReceipt({
        eventId,
        eventType,
        idempotencyKey,
        taskId: task.taskId,
        payload,
        createdAt,
        schemaVersion: 1,
        envelopeSha256: "b".repeat(64),
        consumerId: "orchestrator-outbox-consumer",
        workerAssertion: assertion,
        tenantId: "tenant-beta",
        projectId: "project-blue",
        leaseGeneration: 1,
        now,
      });

      expect(result).toEqual({
        recorded: false,
        reason: "TASK_ADMISSION_REQUIRED",
      });
      expect(sql.exec("SELECT COUNT(*) AS count FROM orchestrator_outbox_receipts").one().count).toBe(0);
    });
  });
});
