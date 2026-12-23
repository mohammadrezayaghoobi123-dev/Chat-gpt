import { describe, expect, it } from "vitest";
import runtime from "../orchestrator-runtime/worker.js";
import { verifyWorkerAssertion } from "../orchestrator-worker-identity.js";

const KEY_SET = JSON.stringify({ test: "a".repeat(64) });

function makeEnv(ledgerStub, overrides = {}) {
  return {
    LEDGER_WORKER_ASSERTION_KEYS: KEY_SET,
    LEDGER_WORKER_ASSERTION_ACTIVE_KID: "test",
    ORCHESTRATOR_LEDGER_ID: "orchestrator-ledger-v1",
    ORCHESTRATOR_LEDGER: {
      idFromName(name) {
        expect(name).toBe("orchestrator-ledger-v1");
        return name;
      },
      get(id) {
        expect(id).toBe("orchestrator-ledger-v1");
        return ledgerStub;
      },
    },
    ...overrides,
  };
}

function request(body, path = "/internal/v1/ledger") {
  return new Request("https://orchestrator-runtime.internal" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orchestrator-protocol": "1",
    },
    body: JSON.stringify(body),
  });
}

describe("private Orchestrator Runtime Worker", () => {
  it("mints a Task-scoped v3 capability and calls only the matching Ledger operation", async () => {
    let received;
    const ledger = {
      async claimTask(input) {
        received = input;
        return { claimed: true, taskId: "task-42" };
      },
    };
    const response = await runtime.fetch(request({
      operation: "claimTask",
      input: {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "agent-alpha",
        leaseMs: 5_000,
      },
    }), makeEnv(ledger));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { claimed: true, taskId: "task-42" } });
    expect(received.workerId).toBe("agent-alpha");
    expect(received.now).toEqual(expect.any(Number));
    await expect(verifyWorkerAssertion(KEY_SET, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "claimTask",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      taskId: null,
      actorId: "agent-alpha",
      nowMs: Date.now(),
    })).resolves.toMatchObject({ actorId: "agent-alpha" });
  });

  it("uses a fixed system principal and reserved scope for Outbox Publisher operations", async () => {
    let received;
    const ledger = {
      async claimOutbox(input) {
        received = input;
        return { claimed: false, reason: "NO_OUTBOX_AVAILABLE" };
      },
    };
    const response = await runtime.fetch(request({
      operation: "claimOutbox",
      input: { leaseMs: 10_000 },
    }), makeEnv(ledger));

    expect(response.status).toBe(200);
    expect(received.workerId).toBe("orchestrator-outbox-publisher");
    await expect(verifyWorkerAssertion(KEY_SET, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "claimOutbox",
      tenantId: "platform",
      projectId: "outbox-publisher",
      taskId: null,
      actorId: "orchestrator-outbox-publisher",
      nowMs: Date.now(),
    })).resolves.toMatchObject({ actorId: "orchestrator-outbox-publisher" });
  });

  it("binds Outbox receipt capabilities to the exact event and envelope", async () => {
    let received;
    const ledger = {
      async recordOutboxReceipt(input) {
        received = input;
        return { recorded: true };
      },
    };
    const input = {
      eventId: "outbox-event-0001",
      eventType: "task.created",
      idempotencyKey: "outbox-idem-0001",
      taskId: "task-42",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      leaseGeneration: 3,
      createdAt: 1_800_000_000_000,
      schemaVersion: 1,
      envelopeSha256: "b".repeat(64),
    };
    const response = await runtime.fetch(request({
      operation: "recordOutboxReceipt",
      input,
    }), makeEnv(ledger));

    expect(response.status).toBe(200);
    expect(received.consumerId).toBe("orchestrator-outbox-consumer");
    await expect(verifyWorkerAssertion(KEY_SET, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "recordOutboxReceipt",
      tenantId: input.tenantId,
      projectId: input.projectId,
      taskId: input.taskId,
      actorId: "orchestrator-outbox-consumer",
      ...input,
      nowMs: Date.now(),
    })).resolves.toMatchObject({
      actorId: "orchestrator-outbox-consumer",
      eventId: input.eventId,
      leaseGeneration: input.leaseGeneration,
      envelopeSha256: input.envelopeSha256,
    });
  });

  it("derives Owner actor identity from the independently signed Owner context and enforces the Task scope", async () => {
    let received;
    const ledger = {
      async executeOwnerCommand(input) {
        received = input;
        return { applied: true };
      },
    };
    const input = {
      assertion: "owner-proof-token",
      assertionContext: { actorId: "owner-42" },
      command: { taskId: "task-42", operation: "cancel" },
      bodySha256: "c".repeat(64),
      provenance: { eventName: "issue_comment.created" },
    };
    const scope = { tenantId: "tenant-alpha", projectId: "project-red", taskId: "task-42" };
    const response = await runtime.fetch(request({
      operation: "executeOwnerCommand",
      scope,
      input,
    }), makeEnv(ledger));

    expect(response.status).toBe(200);
    await expect(verifyWorkerAssertion(KEY_SET, received.workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "executeOwnerCommand",
      ...scope,
      actorId: "owner-42",
      nowMs: Date.now(),
    })).resolves.toMatchObject({ actorId: "owner-42" });
  });

  it("fails closed when signing secrets or the Ledger binding are unavailable", async () => {
    const ledger = { async claimTask() { return { claimed: true }; } };
    const body = {
      operation: "claimTask",
      input: { tenantId: "tenant-alpha", projectId: "project-red", workerId: "agent-alpha" },
    };
    const missingSecret = await runtime.fetch(request(body), makeEnv(ledger, {
      LEDGER_WORKER_ASSERTION_KEYS: undefined,
    }));
    expect(missingSecret.status).toBe(503);
    expect(await missingSecret.json()).toEqual({ error: "runtime_signing_not_configured" });

    const missingBinding = await runtime.fetch(request(body), {
      LEDGER_WORKER_ASSERTION_KEYS: KEY_SET,
      LEDGER_WORKER_ASSERTION_ACTIVE_KID: "test",
    });
    expect(missingBinding.status).toBe(503);
    expect(await missingBinding.json()).toEqual({ error: "ledger_binding_unavailable" });
  });

  it("rejects caller-supplied capabilities, timestamps, unknown operations, and non-internal routes", async () => {
    const ledger = { async claimTask() { return { claimed: true }; } };
    const env = makeEnv(ledger);
    const suppliedAssertion = await runtime.fetch(request({
      operation: "claimTask",
      input: {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "agent-alpha",
        workerAssertion: "caller-controlled",
      },
    }), env);
    expect(suppliedAssertion.status).toBe(400);

    const suppliedTime = await runtime.fetch(request({
      operation: "claimTask",
      input: {
        tenantId: "tenant-alpha",
        projectId: "project-red",
        workerId: "agent-alpha",
        now: 1,
      },
    }), env);
    expect(suppliedTime.status).toBe(400);

    const unknownOperation = await runtime.fetch(request({
      operation: "ensureSchema",
      input: {},
    }), env);
    expect(unknownOperation.status).toBe(400);

    const wrongPath = await runtime.fetch(request({
      operation: "claimTask",
      input: { tenantId: "tenant-alpha", projectId: "project-red", workerId: "agent-alpha" },
    }, "/"), env);
    expect(wrongPath.status).toBe(404);
  });
});
