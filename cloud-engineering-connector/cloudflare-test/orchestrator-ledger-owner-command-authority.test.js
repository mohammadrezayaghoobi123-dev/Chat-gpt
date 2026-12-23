import { TEST_ORCHESTRATOR_PUBLIC_KEYS, TEST_ORCHESTRATOR_PRIVATE_KEYS } from "./orchestrator-ledger-test-helpers.js";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createOwnerAssertion } from "../orchestrator-owner-assertion.js";
import { createOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";
import { sha256Canonical } from "../orchestrator-protocol.js";

const NOW = 1_800_000_000_000;
const OWNER_KEYS = JSON.stringify({ test: "e".repeat(64) });
const WORKER_KEYS = JSON.stringify({ test: "f".repeat(64) });
const TASK = {
  taskId: "owner-authority-task",
  tenantId: "tenant-alpha",
  projectId: "project-red",
  state: "SCHEDULED",
  version: 1,
  createdAt: NOW - 100,
  updatedAt: NOW - 50,
};

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function seedTask(instance) {
  const sql = instance.ctx.storage.sql;
  sql.exec(
    "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    TASK.taskId, "owner-task-idem", "a".repeat(64), TASK.state, TASK.version,
    JSON.stringify(TASK), TASK.createdAt, TASK.updatedAt, TASK.tenantId, TASK.projectId,
  );
}

async function ownerCommand(instance, { includeRuntimeAssertion }) {
  const command = {
    taskId: TASK.taskId,
    eventId: "owner-command-event-0001",
    operation: "cancel",
    reason: "Cancel requested by authorized owner",
  };
  const commandHash = await sha256Canonical(command);
  const assertionContext = {
    actorId: "42",
    repositoryId: 123,
    taskId: command.taskId,
    operation: command.operation,
    deliveryId: "delivery-owner-000001",
    commentId: "12345",
    commandHash,
  };
  const assertion = await createOwnerAssertion(OWNER_KEYS, "test", assertionContext, NOW);
  const workerAssertion = includeRuntimeAssertion
    ? await createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, "test", {
        subject: "orchestrator-runtime",
        operation: "executeOwnerCommand",
        tenantId: TASK.tenantId,
        projectId: TASK.projectId,
        taskId: TASK.taskId,
        actorId: assertionContext.actorId,
        nowMs: NOW,
      })
    : undefined;
  return instance.executeOwnerCommand({
    assertion,
    assertionContext,
    command,
    bodySha256: "b".repeat(64),
    provenance: {
      eventName: "issue_comment.created",
      repository: "org/repo",
      issueNumber: 7,
      commentCreatedAt: NOW - 10,
    },
    workerAssertion,
    now: NOW,
  });
}

function configure(instance) {
  instance.env.LEDGER_OWNER_ASSERTION_KEYS = OWNER_KEYS;
  instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
  instance.env.GITHUB_WEBHOOK_OWNER_ID = "42";
  instance.env.GITHUB_WEBHOOK_REPOSITORY_ID = "123";
  instance.env.GITHUB_WEBHOOK_REPOSITORY = "org/repo";
}

describe("OrchestratorLedger Owner command write authority", () => {
  it("resolves only the stored Task tenant/project scope and returns null for an unknown Task", async () => {
    const ledger = ledgerFor("owner-command-scope-resolution");
    await runInDurableObject(ledger, async instance => {
      configure(instance);
      seedTask(instance);
      expect(instance.getTaskScope({ taskId: TASK.taskId })).toEqual({
        tenantId: TASK.tenantId,
        projectId: TASK.projectId,
      });
      expect(instance.getTaskScope({ taskId: "unknown-owner-task" })).toBeNull();
      expect(instance.getTaskScope({ taskId: "../invalid" })).toBeNull();
    });
  });

  it("rejects a valid Owner command without Runtime capability before any Ledger write", async () => {
    const ledger = ledgerFor("owner-command-runtime-required");
    await runInDurableObject(ledger, async instance => {
      configure(instance);
      seedTask(instance);
      const result = await ownerCommand(instance, { includeRuntimeAssertion: false });
      expect(result).toEqual({ applied: false, reason: "ORCHESTRATOR_REQUIRED" });
      expect(instance.ctx.storage.sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id = ?",
        TASK.taskId,
      ).one()).toEqual({ state: "SCHEDULED", version: 1 });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_audit_events",
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_owner_command_receipts",
      ).one().count).toBe(0);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_ledger_clock WHERE clock_domain = 'owner'",
      ).one().count).toBe(0);
    });
  });

  it("requires both the Owner proof and a Task-scoped Runtime capability to apply a command", async () => {
    const ledger = ledgerFor("owner-command-owner-plus-runtime");
    await runInDurableObject(ledger, async instance => {
      configure(instance);
      seedTask(instance);
      const result = await ownerCommand(instance, { includeRuntimeAssertion: true });
      expect(result).toMatchObject({ applied: true });
      expect(instance.ctx.storage.sql.exec(
        "SELECT state, version FROM orchestrator_tasks WHERE task_id = ?",
        TASK.taskId,
      ).one()).toEqual({ state: "CANCELLED", version: 2 });
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_owner_command_receipts",
      ).one().count).toBe(1);
      expect(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM orchestrator_consumed_assertions WHERE subject = 'orchestrator-runtime'",
      ).one().count).toBe(1);
    });
  });
});
