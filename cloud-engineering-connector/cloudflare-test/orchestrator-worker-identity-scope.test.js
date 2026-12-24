import { beforeAll, describe, expect, it } from "vitest";
import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
  createScheduledWorkerAssertion,
  verifyWorkerAssertion,
  verifyOrchestratorWorkerAssertion,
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

  it("permits a tenant/project-scoped claim capability only for claimTask without a selected task", async () => {
    const claim = {
      ...base,
      operation: "claimTask",
      taskId: null,
    };
    const token = await createAgentWorkerAssertion(keySet, "test", claim);
    await expect(verifyWorkerAssertion(keySet, token, claim)).resolves.toMatchObject({
      tenantId: "tenant-alpha",
      projectId: "project-red",
      taskId: null,
    });
    await expect(createAgentWorkerAssertion(keySet, "test", {
      ...base,
      operation: "transitionTask",
      taskId: null,
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });
});


let orchestratorPrivateKeys;
let orchestratorPublicKeys;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  orchestratorPrivateKeys = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.privateKey) });
  orchestratorPublicKeys = JSON.stringify({ test: await crypto.subtle.exportKey("jwk", pair.publicKey) });
});

describe("Orchestrator Runtime delegated-actor assertions", () => {
  const base = {
    subject: "orchestrator-runtime",
    operation: "recordMessage",
    tenantId: "tenant-alpha",
    projectId: "project-red",
    taskId: "task-42",
    actorId: "agent-alpha",
    nowMs: 1_800_000_000_000,
  };

  it("mints a v3 assertion bound to the exact delegated actor", async () => {
    const token = await createOrchestratorWorkerAssertion(orchestratorPrivateKeys, "test", base);
    expect(token.startsWith("v4.")).toBe(true);
    await expect(verifyOrchestratorWorkerAssertion(orchestratorPublicKeys, token, {
      ...base,
      role: "orchestrator",
    })).resolves.toMatchObject({
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation: "recordMessage",
      actorId: "agent-alpha",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      taskId: "task-42",
    });
  });

  it("rejects the same signed capability when a different actor is supplied", async () => {
    const token = await createOrchestratorWorkerAssertion(orchestratorPrivateKeys, "test", base);
    await expect(verifyOrchestratorWorkerAssertion(orchestratorPublicKeys, token, {
      ...base,
      role: "orchestrator",
      actorId: "agent-beta",
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("refuses to mint an Orchestrator capability without an explicit delegated actor", async () => {
    const { actorId: _actorId, ...withoutActor } = base;
    await expect(createOrchestratorWorkerAssertion(orchestratorPrivateKeys, "test", withoutActor))
      .rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });
});


describe("createTask Admission evidence in Orchestrator capabilities", () => {
  const evidence = Object.freeze({
    issuer: "tenant-directory",
    keyId: "test",
    jti: "admission-jti-identity-000001",
    admissionId: "admission-identity-000001",
    grantSha256: "a".repeat(64),
    principalId: "principal-identity-01",
    tenantId: "tenant-identity-01",
    projectId: "project-identity-01",
    taskId: "task-identity-01",
    taskDigest: "b".repeat(64),
    idempotencyKeyDigest: "c".repeat(64),
    inputHash: "d".repeat(64),
    membershipId: "membership-identity-01",
    membershipVersion: 3,
    policyScopeEpoch: 4,
    policyRuleVersion: 5,
    policyRuleResourceDigest: "*",
    policyDecisionId: "policy-identity-01",
    recheckedAt: 1_800_000_000_000,
    recheckDecisionId: "policy-identity-01",
    issuedAt: 1_799_999_999,
    expiresAt: 1_800_000_060,
  });
  const base = {
    subject: "orchestrator-runtime",
    operation: "createTask",
    tenantId: evidence.tenantId,
    projectId: evidence.projectId,
    taskId: evidence.taskId,
    actorId: "orchestrator-scheduler",
    admissionEvidence: evidence,
    nowMs: 1_800_000_000_000,
  };

  it("requires signed Admission evidence for createTask", async () => {
    const { admissionEvidence: _evidence, ...withoutEvidence } = base;
    await expect(createOrchestratorWorkerAssertion(orchestratorPrivateKeys, "test", withoutEvidence))
      .rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });

  it("binds the complete Admission evidence object into the signed createTask capability", async () => {
    const token = await createOrchestratorWorkerAssertion(orchestratorPrivateKeys, "test", base);
    await expect(verifyOrchestratorWorkerAssertion(orchestratorPublicKeys, token, {
      ...base,
      role: "orchestrator",
    })).resolves.toMatchObject({ admissionEvidence: evidence });

    await expect(verifyOrchestratorWorkerAssertion(orchestratorPublicKeys, token, {
      ...base,
      role: "orchestrator",
      admissionEvidence: { ...evidence, grantSha256: "e".repeat(64) },
    })).rejects.toMatchObject({ code: "AUTHENTICATED_WORKER_REQUIRED" });
  });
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
