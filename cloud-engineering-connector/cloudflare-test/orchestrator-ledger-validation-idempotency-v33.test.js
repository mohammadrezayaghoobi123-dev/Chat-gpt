import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

const KEY_DIGEST = "a".repeat(64);
const RECEIPT_DIGEST = "b".repeat(64);
const RESULT_JSON = JSON.stringify({
  status: "committed",
  taskId: "task-1",
  tenantId: "tenant-1",
  projectId: "project-1",
  resultingTaskVersion: 5,
  auditEventId: "audit-1",
  outboxEventId: "outbox-1",
});
const RESULT_DIGEST = "c".repeat(64);

function jsonSnapshotAtByteLength(targetBytes) {
  const encoder = new TextEncoder();
  let payload = "é";
  let snapshot = JSON.stringify({ payload });
  const paddingBytes = targetBytes - encoder.encode(snapshot).byteLength;
  if (paddingBytes < 0) throw new Error("Target JSON byte length is too small.");
  payload += "x".repeat(paddingBytes);
  snapshot = JSON.stringify({ payload });
  if (encoder.encode(snapshot).byteLength !== targetBytes) {
    throw new Error("Could not construct the requested UTF-8 JSON byte length.");
  }
  return snapshot;
}

function insertIdempotencyResult(sql, overrides = {}, conflictVerb = "INSERT") {
  const row = {
    principal_id: "validator-service",
    environment: "staging",
    operation: "consumeValidationReceipt",
    idempotency_key_sha256: KEY_DIGEST,
    receipt_jti: "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    receipt_sha256: RECEIPT_DIGEST,
    task_id: "task-1",
    tenant_id: "tenant-1",
    project_id: "project-1",
    resulting_task_version: 5,
    result_snapshot_json: RESULT_JSON,
    result_snapshot_sha256: RESULT_DIGEST,
    audit_event_id: "audit-1",
    outbox_event_id: "outbox-1",
    created_at: 200,
    ...overrides,
  };
  sql.exec(
    conflictVerb + " INTO orchestrator_validation_request_idempotency (" +
      "principal_id, environment, operation, idempotency_key_sha256, receipt_jti, receipt_sha256, " +
      "task_id, tenant_id, project_id, resulting_task_version, result_snapshot_json, " +
      "result_snapshot_sha256, audit_event_id, outbox_event_id, created_at" +
    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.principal_id,
    row.environment,
    row.operation,
    row.idempotency_key_sha256,
    row.receipt_jti,
    row.receipt_sha256,
    row.task_id,
    row.tenant_id,
    row.project_id,
    row.resulting_task_version,
    row.result_snapshot_json,
    row.result_snapshot_sha256,
    row.audit_event_id,
    row.outbox_event_id,
    row.created_at,
  );
}

async function expectTamperedTriggerToFailClosed(ledgerName, triggerName, replacementDdl) {
  const ledger = ledgerFor(ledgerName);
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("DROP TRIGGER " + triggerName);
    sql.exec(replacementDdl);
    expect(instance.ping()).toMatchObject({
      ok: false,
      storage: { validationRequestIdempotencyIntegrity: false },
    });
  });
}

describe("OrchestratorLedger validation request idempotency schema v33", () => {
  it("creates and reports the durable request-idempotency result store", async () => {
    const ledger = ledgerFor("validation-request-idempotency-schema-v33");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        "orchestrator_validation_request_idempotency",
      ).toArray()).toHaveLength(1);
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_validation_request_idempotency)")
          .toArray().map(row => row.name),
      );
      expect(instance.ping()).toMatchObject({
        ok: true,
        schemaVersion: 33,
        storage: { validationRequestIdempotencyIntegrity: true },
      });
      for (const column of [
        "principal_id", "environment", "operation", "idempotency_key_sha256",
        "receipt_jti", "receipt_sha256", "task_id", "tenant_id", "project_id",
        "resulting_task_version", "result_snapshot_json", "result_snapshot_sha256",
        "audit_event_id", "outbox_event_id", "created_at",
      ]) {
        expect(columns.has(column), column).toBe(true);
      }
    });
  });

  it("uniquely fences scoped keys and JTI while preserving one immutable replay snapshot", async () => {
    const ledger = ledgerFor("validation-request-idempotency-uniqueness-v33");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        "orchestrator_validation_request_idempotency",
      ).toArray()).toHaveLength(1);
      insertIdempotencyResult(sql);
      const stored = sql.exec(
        "SELECT principal_id, environment, operation, idempotency_key_sha256, receipt_jti, " +
          "receipt_sha256, task_id, tenant_id, project_id, resulting_task_version, " +
          "result_snapshot_json, result_snapshot_sha256, audit_event_id, outbox_event_id " +
        "FROM orchestrator_validation_request_idempotency",
      ).one();
      expect(stored).toMatchObject({
        principal_id: "validator-service",
        environment: "staging",
        operation: "consumeValidationReceipt",
        idempotency_key_sha256: KEY_DIGEST,
        receipt_jti: "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        receipt_sha256: RECEIPT_DIGEST,
        task_id: "task-1",
        tenant_id: "tenant-1",
        project_id: "project-1",
        resulting_task_version: 5,
        result_snapshot_json: RESULT_JSON,
        result_snapshot_sha256: RESULT_DIGEST,
        audit_event_id: "audit-1",
        outbox_event_id: "outbox-1",
      });

      // A key cannot be rebound to another receipt, scope, or committed result.
      expect(() => insertIdempotencyResult(sql, {
        receipt_sha256: "d".repeat(64),
        outbox_event_id: "outbox-conflict",
        audit_event_id: "audit-conflict",
      })).toThrow(/validation request idempotency result cannot be replaced/i);
      expect(() => insertIdempotencyResult(sql, {
        tenant_id: "tenant-other",
        project_id: "project-other",
        result_snapshot_json: JSON.stringify({ status: "different" }),
      })).toThrow(/validation request idempotency result cannot be replaced/i);

      // A receipt JTI cannot be replayed under a different key or principal.
      expect(() => insertIdempotencyResult(sql, {
        principal_id: "other-validator",
        idempotency_key_sha256: "e".repeat(64),
      })).toThrow(/validation request idempotency result cannot be replaced/i);
      expect(() => insertIdempotencyResult(sql, {
        idempotency_key_sha256: "f".repeat(64),
        receipt_jti: "mbv-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        audit_event_id: "audit-1",
        outbox_event_id: "outbox-new",
      }, "INSERT OR REPLACE")).toThrow(/validation request idempotency result cannot be replaced/i);
      expect(() => insertIdempotencyResult(sql, {
        idempotency_key_sha256: "f".repeat(64),
        receipt_jti: "mbv-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
        audit_event_id: "audit-new",
        outbox_event_id: "outbox-1",
      }, "INSERT OR REPLACE")).toThrow(/validation request idempotency result cannot be replaced/i);

      // The stored success snapshot and its audit/outbox references are immutable.
      expect(() => sql.exec(
        "UPDATE orchestrator_validation_request_idempotency " +
          "SET result_snapshot_json = ? WHERE idempotency_key_sha256 = ?",
        JSON.stringify({ status: "rewritten" }),
        KEY_DIGEST,
      )).toThrow(/immutable/i);
      expect(() => sql.exec(
        "DELETE FROM orchestrator_validation_request_idempotency WHERE idempotency_key_sha256 = ?",
        KEY_DIGEST,
      )).toThrow(/immutable/i);
      expect(() => insertIdempotencyResult(sql, {
        idempotency_key_sha256: KEY_DIGEST,
        receipt_jti: "mbv-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      })).toThrow(/validation request idempotency result cannot be replaced/i);
      expect(sql.exec(
        "SELECT result_snapshot_json, audit_event_id, outbox_event_id " +
          "FROM orchestrator_validation_request_idempotency WHERE idempotency_key_sha256 = ?",
        KEY_DIGEST,
      ).one()).toEqual({
        result_snapshot_json: RESULT_JSON,
        audit_event_id: "audit-1",
        outbox_event_id: "outbox-1",
      });
    });
  });

  it("rejects invalid digests and empty result snapshots at the storage boundary", async () => {
    const ledger = ledgerFor("validation-request-idempotency-checks-v33");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        "orchestrator_validation_request_idempotency",
      ).toArray()).toHaveLength(1);
      expect(() => insertIdempotencyResult(sql, {
        idempotency_key_sha256: "not-a-digest",
      })).toThrow(/CHECK constraint failed/);
      expect(() => insertIdempotencyResult(sql, {
        result_snapshot_json: "",
      })).toThrow(/CHECK constraint failed/);
      const exactBoundarySnapshot = jsonSnapshotAtByteLength(32_768);
      expect(new TextEncoder().encode(exactBoundarySnapshot).byteLength).toBe(32_768);
      expect(() => insertIdempotencyResult(sql, {
        idempotency_key_sha256: "f".repeat(64),
        receipt_jti: "mbv-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD",
        audit_event_id: "audit-edge",
        outbox_event_id: "outbox-edge",
        result_snapshot_json: exactBoundarySnapshot,
      })).not.toThrow();

      const oneByteOverSnapshot = exactBoundarySnapshot.replace(/x(?=\\"\\})/, "xx");
      expect(new TextEncoder().encode(oneByteOverSnapshot).byteLength).toBe(32_769);
      expect(() => insertIdempotencyResult(sql, {
        idempotency_key_sha256: "e".repeat(64),
        receipt_jti: "mbv-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE",
        audit_event_id: "audit-over-edge",
        outbox_event_id: "outbox-over-edge",
        result_snapshot_json: oneByteOverSnapshot,
      })).toThrow(/CHECK constraint failed/);
      expect(() => insertIdempotencyResult(sql, {
        result_snapshot_sha256: "not-a-digest",
      })).toThrow(/CHECK constraint failed/);
    });
  });

  it("fails closed when the immutable UPDATE trigger is syntactically present but disabled", async () => {
    await expectTamperedTriggerToFailClosed(
      "validation-request-idempotency-disabled-update-trigger-v33",
      "orchestrator_validation_request_idempotency_no_update",
      `
        CREATE TRIGGER orchestrator_validation_request_idempotency_no_update
        BEFORE UPDATE ON orchestrator_validation_request_idempotency
        WHEN 0
        BEGIN SELECT RAISE(ABORT, 'validation request idempotency results are immutable'); END
      `,
    );
  });

  it("rejects altered case-sensitive SQL literals in the canonical trigger DDL", async () => {
    await expectTamperedTriggerToFailClosed(
      "validation-request-idempotency-altered-trigger-literal-v33",
      "orchestrator_validation_request_idempotency_no_update",
      `
        CREATE TRIGGER orchestrator_validation_request_idempotency_no_update
        BEFORE UPDATE ON orchestrator_validation_request_idempotency
        BEGIN SELECT RAISE(ABORT, 'validation request idempotency results are IMMUTABLE'); END
      `,
    );
  });

  it("fails closed when the immutable DELETE trigger is syntactically present but disabled", async () => {
    await expectTamperedTriggerToFailClosed(
      "validation-request-idempotency-disabled-delete-trigger-v33",
      "orchestrator_validation_request_idempotency_no_delete",
      `
        CREATE TRIGGER orchestrator_validation_request_idempotency_no_delete
        BEFORE DELETE ON orchestrator_validation_request_idempotency
        WHEN 0
        BEGIN SELECT RAISE(ABORT, 'validation request idempotency results are immutable'); END
      `,
    );
  });

  it("fails closed when the no-replace trigger retains expected clauses but adds a bypass", async () => {
    await expectTamperedTriggerToFailClosed(
      "validation-request-idempotency-disabled-replace-trigger-v33",
      "orchestrator_validation_request_idempotency_no_replace",
      `
        CREATE TRIGGER orchestrator_validation_request_idempotency_no_replace
        BEFORE INSERT ON orchestrator_validation_request_idempotency
        WHEN EXISTS (
          SELECT 1 FROM orchestrator_validation_request_idempotency AS existing
          WHERE (existing.principal_id = NEW.principal_id AND existing.environment = NEW.environment
            AND existing.operation = NEW.operation AND existing.idempotency_key_sha256 = NEW.idempotency_key_sha256)
            OR existing.receipt_jti = NEW.receipt_jti
            OR existing.audit_event_id = NEW.audit_event_id
            OR existing.outbox_event_id = NEW.outbox_event_id
        ) AND 0
        BEGIN SELECT RAISE(ABORT, 'validation request idempotency result cannot be replaced'); END
      `,
    );
  });

});
