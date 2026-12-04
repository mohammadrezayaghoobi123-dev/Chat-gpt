import { describe, expect, it } from "vitest";
import {
  createAgentWorkerAssertion,
  createScheduledWorkerAssertion,
  verifyWorkerAssertion,
} from "../orchestrator-worker-identity.js";

describe("task-scoped agent worker assertions", () => {
  const keySet = JSON.stringify({ test: "8".repeat(64) });
  const base = {
    subject: "agent-alpha",
    role: "agent",
    operation: "transitionTask",
    tenantId: "tenant-alpha",
    projectId: "project-red",
    taskId: "task-42",
    nowMs: 1_800_000_000_000,
  };

  it("binds an agent assertion to the exact tenant, project, task, subject, and operation", async () => {
    const token = await createAgentWorkerAssertion(keySet, "test", base);
    expect(token.startsWith("v2.")).toBe(true);
    const verified = await verifyWorkerAssertion(keySet, token, base);
    expect(verified).toMatchObject({
      subject: "agent-alpha",
      role: "agent",
      operation: "transitionTask",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      taskId: "task-42",
    });
  });

  it.each([
    ["tenant", { tenantId: "tenant-beta" }],
    ["project", { projectId: "project-blue" }],
    ["task", { taskId: "task-43" }],
    ["operation", { operation: "releaseLease" }],
    ["subject", { subject: "agent-beta" }],
  ])("rejects a token replayed with a different %s binding", async (_label, override) => {
    const token = await createAgentWorkerAssertion(keySet, "test", base);
    await expect(verifyWorkerAssertion(keySet, token, { ...base, ...override }))
      .rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("rejects reviewer authority from the agent and scheduled-worker assertion domains", async () => {
    const agentToken = await createAgentWorkerAssertion(keySet, "test", base);
    await expect(verifyWorkerAssertion(keySet, agentToken, {
      ...base,
      role: "reviewer",
      operation: "submitCompletionReview",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });

    await expect(createScheduledWorkerAssertion(keySet, "test", {
      subject: "orchestrator-hostile-reviewer",
      role: "reviewer",
      operation: "submitCompletionReview",
      nowMs: base.nowMs,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("binds a Start Reservation assertion to the complete canonical request digest", async () => {
    const reservation = {
      ...base,
      operation: "reserveExecutionStart",
      requestDigest: "a".repeat(64),
    };
    const token = await createAgentWorkerAssertion(keySet, "test", reservation);
    await expect(verifyWorkerAssertion(keySet, token, reservation)).resolves.toMatchObject({
      operation: "reserveExecutionStart",
      requestDigest: reservation.requestDigest,
      tenantId: reservation.tenantId,
      projectId: reservation.projectId,
      taskId: reservation.taskId,
    });
    await expect(verifyWorkerAssertion(keySet, token, {
      ...reservation,
      requestDigest: "b".repeat(64),
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it.each([
    ["missing", undefined],
    ["malformed", "not-a-sha256-digest"],
  ])("refuses to mint a Start Reservation assertion with a %s request digest", async (_label, requestDigest) => {
    await expect(createAgentWorkerAssertion(keySet, "test", {
      ...base,
      operation: "reserveExecutionStart",
      requestDigest,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("binds a stable claim operation ID into the claimTask assertion", async () => {
    const claim = {
      ...base,
      operation: "claimTask",
      taskId: null,
      claimOperationId: "claim-operation-42",
    };
    const token = await createAgentWorkerAssertion(keySet, "test", claim);
    await expect(verifyWorkerAssertion(keySet, token, claim)).resolves.toMatchObject({
      tenantId: "tenant-alpha",
      projectId: "project-red",
      taskId: null,
      claimOperationId: "claim-operation-42",
    });
    await expect(verifyWorkerAssertion(keySet, token, {
      ...claim,
      claimOperationId: "claim-operation-43",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
    await expect(createAgentWorkerAssertion(keySet, "test", {
      ...base,
      operation: "claimTask",
      taskId: null,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
    await expect(createAgentWorkerAssertion(keySet, "test", {
      ...base,
      operation: "transitionTask",
      taskId: null,
      claimOperationId: "claim-operation-42",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });;
});


describe("event-scoped Outbox Consumer assertions", () => {
  const keySet = JSON.stringify({ test: "9".repeat(64) });
  const base = {
    subject: "orchestrator-outbox-consumer",
    role: "consumer",
    operation: "recordOutboxReceipt",
    eventId: "event-alpha",
    eventType: "task.created",
    idempotencyKey: "outbox-idem-alpha",
    taskId: "task-alpha",
    tenantId: "tenant-alpha",
    projectId: "project-red",
    leaseGeneration: 7,
    createdAt: 1_800_000_000_000,
    schemaVersion: 1,
    envelopeSha256: "a".repeat(64),
    nowMs: 1_800_000_000_100,
  };

  it("mints a v2 assertion bound to the exact event, scope, generation, and envelope digest", async () => {
    const token = await createScheduledWorkerAssertion(keySet, "test", base);
    expect(token.startsWith("v2.")).toBe(true);
    await expect(verifyWorkerAssertion(keySet, token, base)).resolves.toMatchObject({
      subject: base.subject,
      role: base.role,
      operation: base.operation,
      eventId: base.eventId,
      eventType: base.eventType,
      idempotencyKey: base.idempotencyKey,
      taskId: base.taskId,
      tenantId: base.tenantId,
      projectId: base.projectId,
      leaseGeneration: base.leaseGeneration,
      createdAt: base.createdAt,
      schemaVersion: base.schemaVersion,
      envelopeSha256: base.envelopeSha256,
    });
  });

  it.each([
    ["event ID", { eventId: "event-beta" }],
    ["event type", { eventType: "task.transitioned" }],
    ["idempotency key", { idempotencyKey: "outbox-idem-beta" }],
    ["task", { taskId: "task-beta" }],
    ["tenant", { tenantId: "tenant-beta" }],
    ["project", { projectId: "project-blue" }],
    ["lease generation", { leaseGeneration: 8 }],
    ["created timestamp", { createdAt: base.createdAt + 1 }],
    ["schema version", { schemaVersion: 2 }],
    ["envelope digest", { envelopeSha256: "b".repeat(64) }],
  ])("rejects a receipt assertion replayed with a different %s", async (_label, override) => {
    const token = await createScheduledWorkerAssertion(keySet, "test", base);
    await expect(verifyWorkerAssertion(keySet, token, { ...base, ...override }))
      .rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it.each([
    ["event ID", { eventId: 7 }],
    ["event type", { eventType: undefined }],
    ["idempotency key", { idempotencyKey: null }],
    ["task ID", { taskId: 9 }],
    ["tenant ID", { tenantId: {} }],
    ["project ID", { projectId: false }],
    ["lease generation", { leaseGeneration: 0 }],
    ["created timestamp", { createdAt: "not-a-timestamp" }],
    ["schema version", { schemaVersion: 0 }],
    ["envelope digest", { envelopeSha256: "not-a-digest" }],
  ])("refuses to mint an assertion with an invalid %s", async (_label, override) => {
    await expect(createScheduledWorkerAssertion(keySet, "test", { ...base, ...override }))
      .rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });
});
