import { admissionTextDigest, taskAdmissionDigest } from "../orchestrator-admission.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
} from "../orchestrator-worker-identity.js";

const testKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const testPrivateJwk = await crypto.subtle.exportKey("jwk", testKeyPair.privateKey);
const testPublicJwk = await crypto.subtle.exportKey("jwk", testKeyPair.publicKey);
export const TEST_ORCHESTRATOR_PRIVATE_KEYS = JSON.stringify({ test: testPrivateJwk, worker: testPrivateJwk });
export const TEST_ORCHESTRATOR_PUBLIC_KEYS = JSON.stringify({ test: testPublicJwk, worker: testPublicJwk });

export function createLedgerWorkerAssertion(keySet, activeKid, expected) {
  if (["claimGitHubDelivery", "createTask", "transitionTask", "recordMessage", "claimTask", "advanceAgentRound", "renewLease", "releaseLease", "enqueueOutbox", "claimOutbox", "failOutbox", "completeOutbox", "recordOutboxReceipt", "appendAuditEvent"].includes(expected.operation)) {
    return createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, activeKid, {
      ...expected,
      subject: "orchestrator-runtime",
      actorId: expected.actorId ?? expected.subject,
    });
  }
  return createAgentWorkerAssertion(keySet, activeKid, expected);
}

export function createOrchestratorOutboxDeadLetterAssertion(keySet, activeKid, nowMs, actorId = "orchestrator-outbox-dlq-archiver") {
  return createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, activeKid, {
    subject: "orchestrator-runtime",
    operation: "recordOutboxDeadLetter",
    tenantId: "platform",
    projectId: "outbox-dlq-archiver",
    taskId: null,
    actorId,
    nowMs,
  });
}

export function createOrchestratorOutboxReceiptAssertion(keySet, activeKid, event, leaseGeneration, nowMs, envelopeSha256 = "c".repeat(64), actorId = "orchestrator-outbox-consumer") {
  return createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, activeKid, {
    subject: "orchestrator-runtime",
    operation: "recordOutboxReceipt",
    tenantId: event.tenantId,
    projectId: event.projectId,
    taskId: event.taskId,
    actorId,
    eventId: event.eventId,
    eventType: event.eventType,
    idempotencyKey: event.idempotencyKey,
    leaseGeneration,
    createdAt: event.createdAt,
    schemaVersion: 1,
    envelopeSha256,
    nowMs,
  });
}

export function createOrchestratorOutboxPublisherAssertion(keySet, activeKid, operation, nowMs, actorId = "orchestrator-outbox-publisher") {
  return createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, activeKid, {
    subject: "orchestrator-runtime",
    operation,
    tenantId: "platform",
    projectId: "outbox-publisher",
    taskId: null,
    actorId,
    nowMs,
  });
}

export async function createOrchestratorTaskCreationAssertion(
  keySet, activeKid, task, nowMs, actorId = "orchestrator-scheduler", { idempotencyKey, inputHash } = {},
) {
  if (typeof idempotencyKey !== "string" || typeof inputHash !== "string" || !/^[a-f0-9]{64}$/.test(inputHash)) {
    throw new TypeError("Task Admission test fixture requires the exact idempotency key and input hash.");
  }
  const fixtureDigest = await sha256Canonical({ tenantId: task.tenantId, projectId: task.projectId, taskId: task.taskId, idempotencyKey, inputHash });
  const policyDecisionId = "policy-decision-" + fixtureDigest.slice(0, 32);
  const admissionEvidence = Object.freeze({
    issuer: "tenant-directory",
    keyId: activeKid,
    jti: "admission-jti-" + fixtureDigest.slice(0, 32),
    admissionId: "admission-" + fixtureDigest.slice(0, 32),
    grantSha256: await sha256Canonical({ fixtureDigest, purpose: "test-admission-grant" }),
    principalId: "principal-test",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest: await taskAdmissionDigest(task),
    idempotencyKeyDigest: await admissionTextDigest(idempotencyKey),
    inputHash,
    membershipId: "membership-test",
    membershipVersion: 1,
    policyScopeEpoch: 0,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId,
    recheckedAt: nowMs,
    recheckDecisionId: policyDecisionId,
    issuedAt: Math.floor(nowMs / 1000) - 1,
    expiresAt: Math.floor(nowMs / 1000) + 7_200,
  });
  return createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, activeKid, {
    subject: "orchestrator-runtime",
    actorId,
    operation: "createTask",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    admissionEvidence,
    nowMs,
  });
}

export async function createScheduledLedgerTask(instance, {
  keySet, activeKid, task, idempotencyKey, inputHash, now, workerId = "orchestrator-scheduler",
}) {
  const workerAssertion = await createOrchestratorTaskCreationAssertion(
    keySet, activeKid, task, now, workerId, { idempotencyKey, inputHash },
  );
  return instance.createTask({ task, idempotencyKey, inputHash, now, workerId, workerAssertion });
}

export function claimLedgerTask(instance, { task, workerId, workerAssertion, leaseMs, now }) {
  return instance.claimTask({
    taskId: task.taskId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    workerId,
    workerAssertion,
    leaseMs,
    now,
  });
}

export function createLedgerTaskRecord({
  taskId, tenantId = "tenant-alpha", projectId = "project-red", state = "SCHEDULED",
  version = 1, createdAt, updatedAt = createdAt, executorId, agentRound = 0,
}) {
  return {
    taskId,
    tenantId,
    projectId,
    ...(executorId === undefined ? {} : { executorId }),
    state,
    version,
    createdAt,
    updatedAt,
    agentRound,
  };
}

export function createScheduledTaskRecord({
  taskId, tenantId = "tenant-alpha", projectId = "project-red", executorId, now,
}) {
  return createLedgerTaskRecord({
    taskId, tenantId, projectId, executorId, state: "SCHEDULED",
    version: 1, createdAt: now, updatedAt: now, agentRound: 0,
  });
}

export function createTaskLedgerAssertion(keySet, activeKid, task, operation, nowMs) {
  return createLedgerWorkerAssertion(keySet, activeKid, {
    subject: "worker-a",
    operation,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    nowMs,
  });
}
