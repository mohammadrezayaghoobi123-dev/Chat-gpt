import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createTaskWithAdmission } from "./task-admission-test-helper.js";

const WORKER_KEYS = JSON.stringify({ test: "f".repeat(64) });
const OWNER_ID = "335530603";
const REPOSITORY_ID = 1398846697;
const REPOSITORY = "mohammadrezayaghoobi123-dev/Chat-gpt";
const OWNER_KEY_SET = JSON.stringify({
  "owner-v1": "3031323334353637383961626364656630313233343536373839616263646566",
});

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function configureOwnerEnvironment(instance) {
  instance.env.LEDGER_OWNER_ASSERTION_KEYS = OWNER_KEY_SET;
  instance.env.GITHUB_WEBHOOK_OWNER_ID = OWNER_ID;
  instance.env.GITHUB_WEBHOOK_REPOSITORY = REPOSITORY;
  instance.env.GITHUB_WEBHOOK_REPOSITORY_ID = String(REPOSITORY_ID);
}

async function ownerCancelInput({ taskId, eventId, deliveryId, commentId, now }) {
  const command = {
    operation: "cancel",
    taskId,
    reason: "Owner requested cancellation",
    eventId,
  };
  const context = {
    actorId: OWNER_ID,
    repositoryId: REPOSITORY_ID,
    taskId,
    operation: command.operation,
    deliveryId,
    commentId,
    commandHash: await sha256Canonical({
      eventId: command.eventId,
      operation: command.operation,
      reason: command.reason,
      taskId: command.taskId,
    }),
  };
  return {
    assertion: await createOwnerAssertion(OWNER_KEY_SET, "owner-v1", context, now),
    assertionContext: context,
    command,
    bodySha256: "c".repeat(64),
    provenance: {
      eventName: "issue_comment.created",
      repository: REPOSITORY,
      issueNumber: 7,
      commentCreatedAt: now,
    },
    now,
  };
}

describe("Registry-bound Owner terminalization boundary", () => {
  it("rejects Owner cancellation while preserving Task, Lease, and Outbox state", async () => {
    const now = Date.now();
    const suffix = crypto.randomUUID();
    const taskId = "task-registry-owner-cancel-" + suffix;
    const tenantId = "tenant-registry-owner-cancel-" + suffix;
    const projectId = "project-registry-owner-cancel-" + suffix;
    const ledger = ledgerFor("registry-owner-cancel-" + suffix);
    const task = {
      taskId,
      tenantId,
      projectId,
      state: "SCHEDULED",
      version: 1,
      createdAt: now,
      updatedAt: now,
      executorId: "agent:worker-1",
      agentRound: 0,
    };

    await runInDurableObject(ledger, async instance => {
      const created = await createTaskWithAdmission(instance, {
        task,
        idempotencyKey: "registry-owner-cancel-idem-" + suffix,
        inputHash: "a".repeat(64),
        now,
        workerKeySet: WORKER_KEYS,
      });
      expect(created.created).toBe(true);

      // A persisted Registry claim attempt is sufficient to bind this Task to
      // the Registry terminalization gate; no external claim is simulated.
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_registry_claim_attempts (" +
          "claim_request_id, tenant_id, project_id, task_id, environment, operation_type, " +
          "scheduler_namespace, operation_id, outbox_id, attempt_number, request_digest, " +
          "claim_assertion, claim_assertion_jti, lease_ms, status, claim_generation, " +
          "claim_event_id, lease_until, terminal_reason, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, 'staging', 'execution_start', 'orchestrator-scheduler', ?, ?, 1, ?, ?, ?, 30000, 'PREPARED', NULL, NULL, NULL, NULL, ?, ?)",
        "registry-claim-" + suffix,
        tenantId,
        projectId,
        taskId,
        "registry-operation-" + suffix,
        "registry-outbox-" + suffix,
        "d".repeat(64),
        "test-registry-claim-assertion",
        "registry-claim-jti-" + suffix,
        now,
        now,
      );

      configureOwnerEnvironment(instance);
    });

    const result = await ledger.executeOwnerCommand(await ownerCancelInput({
      taskId,
      eventId: "owner-registry-cancel-" + suffix,
      deliveryId: "delivery-owner-registry-cancel-" + suffix,
      commentId: String(now),
      now,
    }));

    expect(result).toMatchObject({
      applied: false,
      conflict: true,
      reason: "REGISTRY_TERMINALIZATION_NOT_READY",
    });
    expect(await ledger.getTask({ taskId, tenantId, projectId })).toMatchObject({
      taskId,
      tenantId,
      projectId,
      state: "SCHEDULED",
      version: 1,
    });

    await runInDurableObject(ledger, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_execution_leases WHERE task_id = ?",
        taskId,
      ).one().count).toBe(0);
      expect(sql.exec(
        "SELECT retry_state FROM orchestrator_outbox_events WHERE task_id = ? AND event_type = 'task.admitted'",
        taskId,
      ).one().retry_state).toBe("READY");
      expect(sql.exec(
        "SELECT event_type FROM orchestrator_audit_events WHERE task_id = ? ORDER BY sequence DESC LIMIT 1",
        taskId,
      ).one().event_type).toBe("OWNER_COMMAND_REJECTED");
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_owner_command_receipts WHERE task_id = ?",
        taskId,
      ).one().count).toBe(1);
      expect(sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_owner_consumed_assertions WHERE task_id = ?",
        taskId,
      ).one().count).toBe(1);
    });
  });

  it("continues to allow Owner cancellation for non-Registry-bound Tasks", async () => {
    const now = Date.now();
    const suffix = crypto.randomUUID();
    const taskId = "task-nonregistry-owner-cancel-" + suffix;
    const tenantId = "tenant-nonregistry-owner-cancel-" + suffix;
    const projectId = "project-nonregistry-owner-cancel-" + suffix;
    const ledger = ledgerFor("nonregistry-owner-cancel-" + suffix);
    const task = {
      taskId,
      tenantId,
      projectId,
      state: "SCHEDULED",
      version: 1,
      createdAt: now,
      updatedAt: now,
      executorId: "agent:worker-1",
      agentRound: 0,
    };

    await runInDurableObject(ledger, async instance => {
      const created = await createTaskWithAdmission(instance, {
        task,
        idempotencyKey: "nonregistry-owner-cancel-idem-" + suffix,
        inputHash: "b".repeat(64),
        now,
        workerKeySet: WORKER_KEYS,
      });
      expect(created.created).toBe(true);
      configureOwnerEnvironment(instance);
    });

    const result = await ledger.executeOwnerCommand(await ownerCancelInput({
      taskId,
      eventId: "owner-nonregistry-cancel-" + suffix,
      deliveryId: "delivery-owner-nonregistry-cancel-" + suffix,
      commentId: String(now),
      now,
    }));
    expect(result).toMatchObject({
      applied: true,
      operation: "cancel",
      task: { taskId, state: "CANCELLED", version: 2 },
    });
  });
});
