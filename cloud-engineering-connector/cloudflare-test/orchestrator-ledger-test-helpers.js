import { admissionTextDigest, createTaskAdmissionGrant, taskAdmissionDigest, taskAdmissionGrantDigest } from "../orchestrator-admission.js";
import { env } from "cloudflare:workers";
import { sha256Canonical } from "../orchestrator-protocol.js";
import {
  createAgentWorkerAssertion,
  createOrchestratorWorkerAssertion,
} from "../orchestrator-worker-identity.js";

const testKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const testPrivateJwk = await crypto.subtle.exportKey("jwk", testKeyPair.privateKey);
const testPublicJwk = await crypto.subtle.exportKey("jwk", testKeyPair.publicKey);
const tenantDirectoryTestKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const tenantDirectoryTestPrivateJwk = await crypto.subtle.exportKey("jwk", tenantDirectoryTestKeyPair.privateKey);
const tenantDirectoryTestPublicJwk = await crypto.subtle.exportKey("jwk", tenantDirectoryTestKeyPair.publicKey);
export const TEST_ORCHESTRATOR_PRIVATE_KEYS = JSON.stringify({ test: testPrivateJwk, worker: testPrivateJwk });
export const TEST_ORCHESTRATOR_PUBLIC_KEYS = JSON.stringify({ test: testPublicJwk, worker: testPublicJwk });
export const TEST_TENANT_DIRECTORY_PRIVATE_KEYS = JSON.stringify({ "tenant-test": tenantDirectoryTestPrivateJwk });
export const TEST_TENANT_DIRECTORY_PUBLIC_KEYS = JSON.stringify({ "tenant-test": tenantDirectoryTestPublicJwk });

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
  env.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS = TEST_TENANT_DIRECTORY_PUBLIC_KEYS;
  const taskDigest = await taskAdmissionDigest(task);
  const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
  const fixtureDigest = await sha256Canonical({
    tenantId: task.tenantId, projectId: task.projectId, taskId: task.taskId,
    taskDigest, idempotencyKeyDigest, inputHash,
  });
  const principalId = "principal-test";
  const membershipId = "membership-test";
  const policyDecisionId = "policy-decision-" + fixtureDigest.slice(0, 32);
  const admissionId = "admission-" + fixtureDigest.slice(0, 32);
  const jti = "admission-jti-" + fixtureDigest.slice(0, 32);
  const issuedAt = Math.max(1, Math.floor(nowMs / 1000) - 1);
  const expiresAt = issuedAt + 300;
  const grantExpected = {
    principalId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash,
    membershipId,
    membershipVersion: 1,
    policyScopeEpoch: 0,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId,
    admissionId,
    jti,
    issuedAt,
    expiresAt,
    nowMs,
  };
  const admissionGrant = await createTaskAdmissionGrant(
    TEST_TENANT_DIRECTORY_PRIVATE_KEYS, "tenant-test", grantExpected,
  );
  const admissionEvidence = Object.freeze({
    issuer: "tenant-directory",
    keyId: "tenant-test",
    jti,
    admissionId,
    grantSha256: await taskAdmissionGrantDigest(admissionGrant),
    principalId,
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash,
    membershipId,
    membershipVersion: 1,
    policyScopeEpoch: 0,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId,
    recheckedAt: nowMs,
    recheckDecisionId: policyDecisionId,
    issuedAt,
    expiresAt,
  });
  const workerAssertion = await createOrchestratorWorkerAssertion(TEST_ORCHESTRATOR_PRIVATE_KEYS, activeKid, {
    subject: "orchestrator-runtime",
    actorId,
    operation: "createTask",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    admissionEvidence,
    nowMs,
  });
  return { workerAssertion, admissionGrant };
}

export async function createScheduledLedgerTask(instance, {
  keySet, activeKid, task, idempotencyKey, inputHash, now, workerId = "orchestrator-scheduler",
}) {
  const { workerAssertion, admissionGrant } = await createOrchestratorTaskCreationAssertion(
    keySet, activeKid, task, now, workerId, { idempotencyKey, inputHash },
  );
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS = TEST_TENANT_DIRECTORY_PUBLIC_KEYS;
  return instance.createTask({ task, idempotencyKey, inputHash, now, workerId, workerAssertion, admissionGrant });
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
