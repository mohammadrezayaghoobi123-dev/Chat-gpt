import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { admissionTextDigest, createTaskAdmissionGrant, taskAdmissionDigest, taskAdmissionGrantDigest } from "../orchestrator-admission.js";
import { sha256Canonical } from "../orchestrator-protocol.js";
import { createOrchestratorWorkerAssertion } from "../orchestrator-worker-identity.js";
import {
  TEST_ORCHESTRATOR_PRIVATE_KEYS,
  TEST_ORCHESTRATOR_PUBLIC_KEYS,
} from "./orchestrator-ledger-test-helpers.js";

const NOW = 1_800_000_000_000;
const WORKER_ID = "orchestrator-scheduler";
const tenantDirectoryPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const tenantDirectoryPrivateKeys = JSON.stringify({
  test: await crypto.subtle.exportKey("jwk", tenantDirectoryPair.privateKey),
});
const tenantDirectoryPublicKeys = JSON.stringify({
  test: await crypto.subtle.exportKey("jwk", tenantDirectoryPair.publicKey),
});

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
    expiresAt: Math.floor(now / 1000) + 299,
    ...overrides,
  });
}

async function makeAssertion(task, idempotencyKey, inputHash, now, evidenceOverrides = {}) {
  const evidenceBase = Object.freeze({
    ...(await makeEvidence(task, idempotencyKey, inputHash, now)),
    ...evidenceOverrides,
  });
  const admissionGrant = await createTaskAdmissionGrant(tenantDirectoryPrivateKeys, "test", {
    principalId: evidenceBase.principalId,
    tenantId: evidenceBase.tenantId,
    projectId: evidenceBase.projectId,
    taskId: evidenceBase.taskId,
    taskDigest: evidenceBase.taskDigest,
    idempotencyKeyDigest: evidenceBase.idempotencyKeyDigest,
    inputHash: evidenceBase.inputHash,
    membershipId: evidenceBase.membershipId,
    membershipVersion: evidenceBase.membershipVersion,
    policyScopeEpoch: evidenceBase.policyScopeEpoch,
    policyRuleVersion: evidenceBase.policyRuleVersion,
    policyRuleResourceDigest: evidenceBase.policyRuleResourceDigest,
    policyDecisionId: evidenceBase.policyDecisionId,
    admissionId: evidenceBase.admissionId,
    jti: evidenceBase.jti,
    issuedAt: evidenceBase.issuedAt,
    expiresAt: evidenceBase.expiresAt,
    nowMs: Math.min(now, (evidenceBase.expiresAt - 1) * 1000),
  });
  const evidence = Object.freeze({
    ...evidenceBase,
    keyId: "test",
    grantSha256: await taskAdmissionGrantDigest(admissionGrant),
  });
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
  return { evidence, workerAssertion, admissionGrant, publicKeySet: tenantDirectoryPublicKeys };
}

async function createTask(instance, {
  task = makeTask("admission-task-001"),
  idempotencyKey = "admission-idempotency-001",
  inputHash = "a".repeat(64),
  now = NOW,
  evidenceOverrides = {},
} = {}) {
  instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
  const { evidence, workerAssertion, admissionGrant, publicKeySet } = await makeAssertion(
    task, idempotencyKey, inputHash, now, evidenceOverrides,
  );
  instance.env.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS = publicKeySet;
  const result = await instance.createTask({
    task,
    idempotencyKey,
    inputHash,
    now,
    workerId: WORKER_ID,
    workerAssertion,
    admissionGrant,
  });
  return { evidence, workerAssertion, admissionGrant, publicKeySet, result };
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
      expect(receipt.evidence_sha256).toBe(await sha256Canonical(evidence));
      expect(receipt.evidence_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(receipt.replay_fingerprint_sha256).toMatch(/^[a-f0-9]{64}$/);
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
        evidenceOverrides: { admissionId: "admission-jti-conflict-different" },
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
  it("serializes concurrent requests carrying the same Admission JTI into one create and one replay", async () => {
    const ledger = ledgerFor("admission-receipt-concurrent-replay");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS = tenantDirectoryPublicKeys;
      const task = makeTask("admission-concurrent-task");
      const first = await makeAssertion(task, "admission-concurrent-key", "b".repeat(64), NOW);
      const second = await makeAssertion(task, "admission-concurrent-key", "b".repeat(64), NOW);
      const request = (workerAssertion, admissionGrant) => instance.createTask({
        task,
        idempotencyKey: "admission-concurrent-key",
        inputHash: "b".repeat(64),
        now: NOW,
        workerId: WORKER_ID,
        workerAssertion,
        admissionGrant,
      });
      const results = await Promise.all([
        request(first.workerAssertion, first.admissionGrant),
        request(second.workerAssertion, second.admissionGrant),
      ]);
      expect(results.filter(result => result.created).length).toBe(1);
      expect(results.filter(result => result.replay).length).toBe(1);
      expect(first.evidence.jti).toBe(second.evidence.jti);
      expect(first.workerAssertion).not.toBe(second.workerAssertion);
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(1);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(1);
      expect(count(sql, "orchestrator_audit_events")).toBe(1);
      expect(count(sql, "orchestrator_consumed_assertions")).toBe(2);
    });
  });

  it("rolls back Task, audit event, receipt, and assertion consumption when receipt insertion fails after the audit append", async () => {
    const ledger = ledgerFor("admission-receipt-post-insert-rollback");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(`
        CREATE TRIGGER test_fail_after_task_admission_receipt
        AFTER INSERT ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'injected post-receipt failure'); END
      `);
      await expect(createTask(instance, {
        task: makeTask("admission-post-receipt-rollback-task"),
        idempotencyKey: "admission-post-receipt-rollback-key",
      })).rejects.toThrow();
      expect(count(sql, "orchestrator_tasks")).toBe(0);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(0);
      expect(count(sql, "orchestrator_audit_events")).toBe(0);
      expect(count(sql, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

  it("keeps pre-v15 Tasks explicitly legacy and does not fabricate an Admission receipt", async () => {
    const ledger = ledgerFor("admission-receipt-legacy-task");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const task = makeTask("admission-legacy-task");
      const idempotencyKey = "admission-legacy-key";
      const inputHash = "c".repeat(64);
      const scopedKey = "tp1:" + task.tenantId.length + ":" + task.tenantId +
        ":" + task.projectId.length + ":" + task.projectId +
        ":" + idempotencyKey.length + ":" + idempotencyKey;
      instance.ctx.storage.sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        task.taskId, scopedKey, inputHash, task.state, task.version, JSON.stringify(task),
        task.createdAt, task.updatedAt, task.tenantId, task.projectId,
      );
      const result = await createTask(instance, { task, idempotencyKey, inputHash });
      expect(result.result).toMatchObject({
        created: false,
        conflict: true,
        reason: "LEGACY_TASK_ADMISSION_UNVERIFIED",
      });
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(1);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(0);
      expect(count(sql, "orchestrator_audit_events")).toBe(0);
    });
  });

  it("does not allow an issuer-scoped Admission JTI to be reused in another tenant", async () => {
    const ledger = ledgerFor("admission-receipt-cross-tenant-jti");
    await runInDurableObject(ledger, async instance => {
      const first = await createTask(instance, {
        task: makeTask("admission-cross-tenant-first", "tenant-alpha", "project-red"),
        idempotencyKey: "admission-cross-tenant-first-key",
        inputHash: "d".repeat(64),
      });
      const second = await createTask(instance, {
        task: makeTask("admission-cross-tenant-second", "tenant-beta", "project-blue"),
        idempotencyKey: "admission-cross-tenant-second-key",
        inputHash: "e".repeat(64),
        evidenceOverrides: { jti: first.evidence.jti },
      });
      expect(first.result.created).toBe(true);
      expect(second.result).toMatchObject({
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

  it("chains each Admission audit event to the previous scoped event hash", async () => {
    const ledger = ledgerFor("admission-receipt-audit-chain");
    await runInDurableObject(ledger, async instance => {
      await createTask(instance, {
        task: makeTask("admission-chain-task-one"),
        idempotencyKey: "admission-chain-key-one",
        inputHash: "1".repeat(64),
      });
      await createTask(instance, {
        task: makeTask("admission-chain-task-two"),
        idempotencyKey: "admission-chain-key-two",
        inputHash: "2".repeat(64),
      });
      const rows = instance.ctx.storage.sql.exec(
        "SELECT event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence",
        "tenant-alpha",
        "project-red",
      ).toArray();
      expect(rows).toHaveLength(2);
      let previousHash = null;
      for (const row of rows) {
        expect(row.previous_hash).toBe(previousHash);
        const expectedHash = await sha256Canonical({
          eventId: row.event_id,
          taskId: row.task_id,
          actorId: row.actor_id,
          actorRole: row.actor_role,
          eventType: row.event_type,
          details: JSON.parse(row.details_json),
          occurredAt: row.created_at,
          previousHash,
        });
        expect(row.event_hash).toBe(expectedHash);
        previousHash = row.event_hash;
      }
    });
  });

  it("rolls back all v15 schema objects when the migration marker cannot be recorded", async () => {
    const ledger = ledgerFor("admission-receipt-migration-atomicity");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_update");
      sql.exec("DROP TRIGGER orchestrator_task_admission_receipts_no_delete");
      sql.exec("DROP INDEX orchestrator_task_admission_receipts_by_scope");
      sql.exec("DROP TABLE orchestrator_task_admission_receipts");
      sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 15");
      sql.exec(`
        CREATE TRIGGER test_fail_task_admission_migration_marker
        BEFORE INSERT ON orchestrator_schema_migrations
        WHEN NEW.version = 15
        BEGIN SELECT RAISE(ABORT, 'injected schema marker failure'); END
      `);

      expect(() => instance.ensureSchema()).toThrow();
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_task_admission_receipts'",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'orchestrator_task_admission_receipts_by_scope'",
      ).toArray()).toHaveLength(0);
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'orchestrator_task_admission_receipts_%'",
      ).toArray()).toHaveLength(0);
      expect(count(sql, "orchestrator_schema_migrations")).toBeGreaterThan(0);
      expect(sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 15",
      ).toArray()).toHaveLength(0);

      sql.exec("DROP TRIGGER test_fail_task_admission_migration_marker");
      expect(() => instance.ensureSchema()).not.toThrow();
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 15 });
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_task_admission_receipts'",
      ).toArray()).toHaveLength(1);
    });
  });


  it("fails closed when the Ledger-owned TenantDirectory public-key set is missing", async () => {
    const ledger = ledgerFor("admission-receipt-missing-ledger-keyset");
    await runInDurableObject(ledger, async instance => {
      const task = makeTask("admission-missing-keyset-task");
      const idempotencyKey = "admission-missing-keyset-key";
      const inputHash = "9".repeat(64);
      const { workerAssertion, admissionGrant } = await makeAssertion(task, idempotencyKey, inputHash, NOW);
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      delete instance.env.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS;

      const result = await instance.createTask({
        task, idempotencyKey, inputHash, now: NOW, workerId: WORKER_ID,
        workerAssertion, admissionGrant,
      });
      expect(result).toMatchObject({ created: false, reason: "ADMISSION_GRANT_INVALID" });
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(0);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(0);
      expect(count(sql, "orchestrator_audit_events")).toBe(0);
    });
  });

  it("persists only Grant digests and bounded evidence, never the raw Grant", async () => {
    const ledger = ledgerFor("admission-receipt-no-raw-grant-persistence");
    await runInDurableObject(ledger, async instance => {
      const created = await createTask(instance, {
        task: makeTask("admission-no-raw-grant-task"),
        idempotencyKey: "admission-no-raw-grant-key",
      });
      expect(created.result.created).toBe(true);
      const sql = instance.ctx.storage.sql;
      const taskRow = sql.exec(
        "SELECT task_json FROM orchestrator_tasks WHERE task_id = ?",
        "admission-no-raw-grant-task",
      ).one();
      const receiptRow = sql.exec(
        "SELECT evidence_json FROM orchestrator_task_admission_receipts WHERE task_id = ?",
        "admission-no-raw-grant-task",
      ).one();
      const auditRow = sql.exec(
        "SELECT details_json FROM orchestrator_audit_events WHERE task_id = ?",
        "admission-no-raw-grant-task",
      ).one();
      expect(taskRow.task_json).not.toContain(created.admissionGrant);
      expect(receiptRow.evidence_json).not.toContain(created.admissionGrant);
      expect(auditRow.details_json).not.toContain(created.admissionGrant);
      expect(receiptRow.evidence_json).toContain(created.evidence.grantSha256);
    });
  });

  it("rejects an attacker-signed Grant even when Orchestrator evidence is valid", async () => {
    const ledger = ledgerFor("admission-receipt-forged-tenant-directory-grant");
    await runInDurableObject(ledger, async instance => {
      instance.env.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS = TEST_ORCHESTRATOR_PUBLIC_KEYS;
      const task = makeTask("admission-forged-grant-task");
      const idempotencyKey = "admission-forged-grant-key";
      const inputHash = "f".repeat(64);
      const now = NOW;
      const rawEvidenceBase = await makeEvidence(task, idempotencyKey, inputHash, now);
      const evidenceBase = { ...rawEvidenceBase, expiresAt: rawEvidenceBase.issuedAt + 300 };

      const trustedPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
      const attackerPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
      const trustedPublicKeySet = JSON.stringify({
        tenant: await crypto.subtle.exportKey("jwk", trustedPair.publicKey),
      });
      const attackerPrivateKeySet = JSON.stringify({
        attacker: await crypto.subtle.exportKey("jwk", attackerPair.privateKey),
      });
      const admissionGrant = await createTaskAdmissionGrant(attackerPrivateKeySet, "attacker", {
        principalId: evidenceBase.principalId,
        tenantId: evidenceBase.tenantId,
        projectId: evidenceBase.projectId,
        taskId: evidenceBase.taskId,
        taskDigest: evidenceBase.taskDigest,
        idempotencyKeyDigest: evidenceBase.idempotencyKeyDigest,
        inputHash: evidenceBase.inputHash,
        membershipId: evidenceBase.membershipId,
        membershipVersion: evidenceBase.membershipVersion,
        policyScopeEpoch: evidenceBase.policyScopeEpoch,
        policyRuleVersion: evidenceBase.policyRuleVersion,
        policyRuleResourceDigest: evidenceBase.policyRuleResourceDigest,
        policyDecisionId: evidenceBase.policyDecisionId,
        admissionId: evidenceBase.admissionId,
        jti: evidenceBase.jti,
        issuedAt: evidenceBase.issuedAt,
        expiresAt: evidenceBase.expiresAt,
        nowMs: now,
      });
      const evidence = Object.freeze({
        ...evidenceBase,
        keyId: "attacker",
        grantSha256: await taskAdmissionGrantDigest(admissionGrant),
      });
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
      instance.env.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS = trustedPublicKeySet;

      const result = await instance.createTask({
        task,
        idempotencyKey,
        inputHash,
        now,
        workerId: WORKER_ID,
        workerAssertion,
        admissionGrant,
      });

      expect(result.created).toBe(false);
      const sql = instance.ctx.storage.sql;
      expect(count(sql, "orchestrator_tasks")).toBe(0);
      expect(count(sql, "orchestrator_task_admission_receipts")).toBe(0);
      expect(count(sql, "orchestrator_audit_events")).toBe(0);
      expect(count(sql, "orchestrator_consumed_assertions")).toBe(0);
    });
  });

});
