import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { admissionTextDigest, taskAdmissionDigest } from "../orchestrator-admission.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";
import {
  TEST_ORCHESTRATOR_PRIVATE_KEYS,
  TEST_ORCHESTRATOR_PUBLIC_KEYS,
} from "./orchestrator-ledger-test-helpers.js";

const NOW = 1_800_000_000_000;
const WORKER_ID = "orchestrator-scheduler";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function makeTask(taskId, tenantId = "tenant-alpha", projectId = "project-red", now = NOW) {
  return {
    taskId,
    tenantId,
    projectId,
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "worker-admission-test",
    agentRound: 0,
  };
}

async function makeEvidence(task, idempotencyKey, inputHash, now, overrides = {}) {
  const taskDigest = await taskAdmissionDigest(task);
  const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
  const fixtureDigest = await sha256Canonical({
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash,
  });
  const policyDecisionId = "policy-admission-" + fixtureDigest.slice(0, 24);
  const admissionId = "admission-" + fixtureDigest.slice(0, 24);
  return Object.freeze({
    issuer: "tenant-directory",
    keyId: "test",
    jti: "admission-jti-" + fixtureDigest.slice(0, 32),
    admissionId,
    grantSha256: await sha256Canonical({ fixtureDigest, admissionId }),
    principalId: "principal-admission-test",
    tenantId: task.tenantId,
    projectId: task.projectId,
    taskId: task.taskId,
    taskDigest,
    idempotencyKeyDigest,
    inputHash,
    membershipId: "membership-admission-test",
    membershipVersion: 1,
    policyScopeEpoch: 0,
    policyRuleVersion: 1,
    policyRuleResourceDigest: "*",
    policyDecisionId,
    recheckedAt: now,
    recheckDecisionId: policyDecisionId,
    issuedAt: Math.floor(now / 1000) - 1,
    expiresAt: Math.floor(now / 1000) + 300,
    ...overrides,
  });
}

async function makeAssertion(task, idempotencyKey, inputHash, now, evidenceOverrides = {}) {
  const evidence = await makeEvidence(task, idempotencyKey, inputHash, now, evidenceOverrides);
  const workerAssertion = await createOrchestratorWorkerAssertion(
    TEST_ORCHESTRATOR_PRIVATE_KEYS,
    "test",
    {
      subject: "orchestrator-runtime",
      actorId: WORKER_ID,
      operation: "createTask",
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      admissionEvidence: evidence,
      nowMs: now,
    },
  );
  return { evidence, workerAssertion };
}

async function createTask(instance, {
  task = makeTask("admission-task-001"),
  idempotencyKey = "admission-idempotency-001",
  inputHash = "a".repeat(64),
  now = NOW,
  evidenceOverrides = {},
} = {}) {
  instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
  const { evidence, workerAssertion } = await makeAssertion(
    task, idempotencyKey, inputHash, now, evidenceOverrides,
  );
  const result = await instance.createTask({
    task,
    idempotencyKey,
    inputHash,
    now,
    workerId: WORKER_ID,
    workerAssertion,
  });
  return { evidence, workerAssertion, result };
}

function count(sql, table) {
  return Number(sql.exec("SELECT COUNT(*) AS count FROM " + table).one().count);
}

describe("OrchestratorLedger atomic Task Admission receipts", () => {
  it("creates one immutable Admission receipt and one audit event with the Task", async () => {
    const ledger = ledgerFor("admission-receipt-first-create");
    await runInDurableObject(ledger, async instance => {
      const { evidence, result } = await createTask(instance);
      expect(result).toMatchObject({ created: true, task: { taskId: "admission-task-001" } });
      expect(instance.ping().schemaVersion).toBe(15);

      const sql = instance.ctx.storage.sql;
      const receipt = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE issuer = ? AND admission_jti = ?",
        evidence.issuer,
        evidence.jti,
      ).one();
      expect(receipt).toMatchObject({
        issuer: evidence.issuer,
        key_id: evidence.keyId,
        admission_jti: evidence.jti,
        grant_sha256: evidence.grantSha256,
        admission_id: evidence.admissionId,
        tenant_id: evidence.tenantId,
        project_id: evidence.projectId,
        task_id: evidence.taskId,
      });
      expect(JSON.parse(receipt.evidence_json)).toEqual(evidence);
      expect(receipt.evidence_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(count(sql, "orchestrator_tasks")).toBe(1);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(1);
      expect(count(sql, "orchestrator_audit_events")).toBe(1);
      expect(sql.exec(
        "SELECT event_type FROM orchestrator_audit_events WHERE event_id = ?",
        receipt.audit_event_id,
      ).one().event_type).toBe("TASK_ADMISSION_ACCEPTED");
    });
  });

  it("treats the same Admission JTI as an exact replay even with a fresh Orchestrator assertion JTI", async () => {
    const ledger = ledgerFor("admission-receipt-exact-replay");
    await runInDurableObject(ledger, async instance => {
      const task = makeTask("admission-replay-task");
      const first = await createTask(instance, { task, idempotencyKey: "admission-replay-key" });
      const second = await createTask(instance, {
        task,
        idempotencyKey: "admission-replay-key",
        evidenceOverrides: { recheckedAt: NOW + 1_000 },
      });
      expect(first.result.created).toBe(true);
      expect(second.result).toMatchObject({ created: false, replay: true, task: { taskId: task.taskId } });
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(1);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(1);
      expect(count(sql, "orchestrator_audit_events")).toBe(1);
      expect(count(sql, "orchestrator_consumed_assertions")).toBe(2);
      expect(first.workerAssertion).not.toBe(second.workerAssertion);
      expect(first.evidence.jti).toBe(second.evidence.jti);
      expect(first.evidence.recheckedAt).not.toBe(second.evidence.recheckedAt);
    });
  });

  it("rejects the same Admission JTI when the signed grant digest changes", async () => {
    const ledger = ledgerFor("admission-receipt-jti-digest-conflict");
    await runInDurableObject(ledger, async instance => {
      const task = makeTask("admission-jti-conflict-task");
      const first = await createTask(instance, { task, idempotencyKey: "admission-jti-conflict-key" });
      const conflicting = await createTask(instance, {
        task,
        idempotencyKey: "admission-jti-conflict-key",
        evidenceOverrides: { grantSha256: "f".repeat(64) },
      });
      expect(first.result.created).toBe(true);
      expect(conflicting.result).toMatchObject({
        created: false,
        conflict: true,
        reason: "ADMISSION_JTI_REPLAY_CONFLICT",
      });
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(1);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(1);
      expect(count(sql, "orchestrator_audit_events")).toBe(1);
    });
  });

  it("does not let a different Admission JTI inherit an existing Task's idempotent result", async () => {
    const ledger = ledgerFor("admission-receipt-new-jti-existing-task");
    await runInDurableObject(ledger, async instance => {
      const task = makeTask("admission-new-jti-task");
      const first = await createTask(instance, { task, idempotencyKey: "admission-new-jti-key" });
      const second = await createTask(instance, {
        task,
        idempotencyKey: "admission-new-jti-key",
        evidenceOverrides: {
          jti: "admission-jti-independent-second-grant",
          admissionId: "admission-independent-second-grant",
        },
      });
      expect(first.result.created).toBe(true);
      expect(second.result).toMatchObject({
        created: false,
        conflict: true,
        reason: "ADMISSION_REAUTHORIZATION_REQUIRED",
      });
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(1);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(1);
    });
  });

  it("rolls back Task, Admission receipt, audit event, and assertion consumption when audit append fails", async () => {
    const ledger = ledgerFor("admission-receipt-audit-rollback");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(`
        CREATE TRIGGER test_fail_task_admission_audit
        BEFORE INSERT ON orchestrator_audit_events
        WHEN NEW.event_type = 'TASK_ADMISSION_ACCEPTED'
        BEGIN SELECT RAISE(ABORT, 'injected admission audit failure'); END
      `);
      await expect(createTask(instance, {
        task: makeTask("admission-audit-rollback-task"),
        idempotencyKey: "admission-audit-rollback-key",
      })).rejects.toThrow();
      expect(count(sql, "orchestrator_tasks")).toBe(0);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(0);
      expect(count(sql, "orchestrator_audit_events")).toBe(0);
      expect(count(sql, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("rejects an Admission grant expired at the Ledger transaction time without creating a Task", async () => {
    const ledger = ledgerFor("admission-receipt-expired-at-ledger");
    await runInDurableObject(ledger, async instance => {
      const task = makeTask("admission-expired-task");
      const result = await createTask(instance, {
        task,
        idempotencyKey: "admission-expired-key",
        evidenceOverrides: { expiresAt: Math.floor(NOW / 1000) },
      });
      expect(result.result).toMatchObject({ created: false, reason: "ADMISSION_GRANT_EXPIRED" });
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(0);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(0);
      expect(count(sql, "orchestrator_audit_events")).toBe(0);
    });
  });

  it("rejects UPDATE and DELETE attempts against an Admission receipt", async () => {
    const ledger = ledgerFor("admission-receipt-immutable-guards");
    await runInDurableObject(ledger, async instance => {
      const { evidence, result } = await createTask(instance, {
        task: makeTask("admission-immutable-task"),
        idempotencyKey: "admission-immutable-key",
      });
      expect(result.created).toBe(true);
      const sql = instance.ctx.storage.sql;
      const receipt = sql.exec(
        "SELECT receipt_id FROM orchestrator_task_admission_receipts WHERE issuer = ? AND admission_jti = ?",
        evidence.issuer,
        evidence.jti,
      ).one();
      expect(() => sql.exec(
        "UPDATE orchestrator_task_admission_receipts SET grant_sha256 = ? WHERE receipt_id = ?",
        "0".repeat(64),
        receipt.receipt_id,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM orchestrator_task_admission_receipts WHERE receipt_id = ?",
        receipt.receipt_id,
      )).toThrow();
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(1);
    });
  });
});
