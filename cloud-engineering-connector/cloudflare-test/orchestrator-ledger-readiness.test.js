import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

function ledgerFor(name) {
  return env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(name));
}

function expectRegistryReservationReceiptReady(instance) {
  expect(instance.ping()).toMatchObject({
    ok: true,
    schemaVersion: 33,
    storage: { registryReservationReceiptIntegrity: true },
  });
}

describe("OrchestratorLedger readiness and integrity diagnostics", () => {
  it("keeps deep SQLite integrity scans off the readiness path", async () => {
    const ledger = ledgerFor("readiness-bounded-check");
    await runInDurableObject(ledger, async instance => {
      const execSpy = vi.spyOn(instance.ctx.storage.sql, "exec");
      const result = instance.ping();

      expect(result.ok).toBe(true);
      expect(result.schemaVersion).toBe(33);
      expect(result.storage.requiredTables).toBe(true);
      expect(result.storage.registryClaimIntegrity).toBe(true);
      expect(result.storage.registryClaimAuditIntegrity).toBe(true);
      expect(result.storage.taskAdmissionReceiptIntegrity).toBe(true);
      expect(result.storage.registryReservationReceiptIntegrity).toBe(true);
      expect(result.storage.completionReviewChallengeNonce).toBe(true);
      expect(result.storage.completionReviewReceipts).toBe(true);
      expect(result.storage.reconciliationIndex).toBe(true);
      expect(result.storage).not.toHaveProperty("integrityCheck");
      expect(execSpy.mock.calls.some(([statement]) =>
        String(statement).toLowerCase().includes("quick_check")
      )).toBe(false);

      execSpy.mockRestore();
    });
  });


  it("fails closed when the reconciliation index name exists with an incorrect definition", async () => {
    const ledger = ledgerFor("readiness-v21-wrong-index-definition");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX orchestrator_execution_leases_by_scope_expiry_task");
      sql.exec(
        "CREATE INDEX orchestrator_execution_leases_by_scope_expiry_task " +
          "ON orchestrator_execution_leases(tenant_id, project_id) WHERE worker_id IS NOT NULL"
      );

      const result = instance.ping();
      expect(result.ok).toBe(false);
      expect(result.storage.reconciliationIndex).toBe(false);
    });
  });

  it("rejects a reconciliation index whose partial predicate is broader than the required definition", async () => {
    const ledger = ledgerFor("readiness-v21-broadened-index-predicate");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX orchestrator_execution_leases_by_scope_expiry_task");
      sql.exec(
        "CREATE INDEX orchestrator_execution_leases_by_scope_expiry_task " +
          "ON orchestrator_execution_leases(tenant_id, project_id, lease_until, task_id) " +
          "WHERE worker_id IS NOT NULL OR lease_until >= 0"
      );

      const result = instance.ping();
      expect(result.ok).toBe(false);
      expect(result.storage.reconciliationIndex).toBe(false);
    });
  });

  it("runs the deep SQLite integrity check only through an explicit diagnostic", async () => {
    const ledger = ledgerFor("explicit-integrity-diagnostic");
    await runInDurableObject(ledger, async instance => {
      const execSpy = vi.spyOn(instance.ctx.storage.sql, "exec");
      const result = instance.checkIntegrity();

      expect(result.ok).toBe(true);
      expect(result.integrityCheck).toBe("ok");
      expect(execSpy.mock.calls.some(([statement]) =>
        String(statement).toLowerCase().includes("quick_check")
      )).toBe(true);

      execSpy.mockRestore();
    });
  });
});

  it("applies the v21 reconciliation index migration idempotently and verifies its partial predicate", async () => {
    const ledger = ledgerFor("readiness-v21-idempotent-migration");
    await runInDurableObject(ledger, async instance => {
      instance.ensureSchema();
      instance.ensureSchema();

      const migrationRows = instance.ctx.storage.sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 21",
      ).toArray();
      const indexRows = instance.ctx.storage.sql.exec(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='orchestrator_execution_leases_by_scope_expiry_task'",
      ).toArray();

      expect(migrationRows).toHaveLength(1);
      expect(indexRows).toHaveLength(1);
      expect(indexRows[0].sql).toContain("WHERE worker_id IS NOT NULL");
      expect(instance.ping().ok).toBe(true);
    });
  });


it("applies the v22 completion-review request migration idempotently and exposes its immutable table", async () => {
  const ledger = ledgerFor("readiness-v22-review-request-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();

    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 22",
    ).toArray();
    const tableRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_completion_review_requests'",
    ).toArray();
    const triggerRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_completion_review_requests_immutable_fields'," +
        "'orchestrator_completion_review_requests_no_delete')",
    ).toArray();

    expect(migrationRows).toHaveLength(1);
    expect(tableRows).toHaveLength(1);
    expect(triggerRows).toHaveLength(2);
    expect(instance.ping().schemaVersion).toBe(33);
    expect(instance.ping().storage.requiredTables).toBe(true);
    expect(instance.ping().storage.completionReviewReceipts).toBe(true);
  });
});

it("owns orchestration persistence without creating Brain Store tables", async () => {
  const ledger = ledgerFor("orchestration-ownership-boundary");
  await runInDurableObject(ledger, async instance => {
    const tables = new Set(instance.ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map(row => row.name));
    expect(tables.has("orchestrator_tasks")).toBe(true);
    expect(tables.has("orchestrator_execution_leases")).toBe(true);
    for (const name of ["knowledge_entities", "knowledge_relationships", "knowledge_tags"]) {
      expect(tables.has(name)).toBe(false);
    }
  });
});


it("applies schema v24 immutable completion-review receipt migration idempotently", async () => {
  const ledger = ledgerFor("readiness-v24-review-receipt-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();
    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 24",
    ).toArray();
    const tableRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_completion_review_receipts'",
    ).toArray();
    const triggerRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_completion_review_receipts_immutable_fields'," +
        "'orchestrator_completion_review_receipts_no_delete','orchestrator_completion_review_receipts_no_replace')",
    ).toArray();
    expect(migrationRows).toHaveLength(1);
    expect(tableRows).toHaveLength(1);
    expect(triggerRows).toHaveLength(3);
    expect(instance.ping()).toMatchObject({
      ok: true,
      schemaVersion: 33,
      storage: {
        completionReviewReceipts: true,
        completionReviewLeases: true,
      },
    });
  });
});


it("initializes coordinated TenantDirectory v15 lifecycle beside Ledger v25", async () => {
  const tenantDirectory = env.TENANT_DIRECTORY.get(
    env.TENANT_DIRECTORY.idFromName("tenant-directory-v13-ledger-v25-integration"),
  );
  await runInDurableObject(tenantDirectory, async instance => {
    instance.ensureSchema();
    const status = instance.ping();
    const sql = instance.ctx.storage.sql;
    expect(status).toMatchObject({ ok: true, schemaVersion: 17, membershipRevocationFinalizationIntegrity: true, leaseRenewalReservationIntegrity: true });
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_execution_key_rotations'",
    ).toArray()).toHaveLength(1);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_emergency_key_replacements'",
    ).toArray()).toHaveLength(1);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_lease_renewal_reservations'",
    ).toArray()).toHaveLength(1);
  });

  const ledger = ledgerFor("tenant-directory-v11-ledger-v25-integration");
  await runInDurableObject(ledger, async instance => {
    expect(instance.ping().schemaVersion).toBeGreaterThanOrEqual(24);
  });
});


describe("OrchestratorLedger terminal task receipts", () => {
  it("returns a scoped immutable receipt only for a task with its admission receipt", async () => {
    const stub = env.ORCHESTRATOR_LEDGER.get(
      env.ORCHESTRATOR_LEDGER.idFromName("terminal-task-receipt"),
    );
    // runInDurableObject below initializes the SQLite-backed Durable Object.

    const now = Date.now();
    const taskId = "task-terminal-receipt-001";
    const tenantId = "tenant-terminal-receipt-001";
    const projectId = "project-terminal-receipt-001";
    const task = {
      taskId,
      tenantId,
      projectId,
      state: "COMPLETED",
      version: 3,
      createdAt: now - 1_000,
      updatedAt: now,
    };
    const admission = {
      admissionId: "admission-terminal-receipt-001",
      jti: "jti-terminal-receipt-001",
      taskId,
      tenantId,
      projectId,
      principalId: "principal-terminal-receipt",
      action: "task.create",
      resourceDigest: "1".repeat(64),
      taskDigest: "2".repeat(64),
      idempotencyKeyDigest: "3".repeat(64),
      inputHash: "4".repeat(64),
      membershipId: "membership-terminal-receipt",
      membershipVersion: 1,
      policyScopeEpoch: 0,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "5".repeat(64),
      policyDecisionId: "decision-terminal-receipt",
      issuedAt: now - 2_000,
      expiresAt: now - 1_000,
      keyId: "registry-test",
      grantDigest: "6".repeat(64),
      createdAt: now - 2_000,
    };

    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO orchestrator_tasks(" +
        "task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        taskId,
        "idempotency-terminal-receipt-001",
        "4".repeat(64),
        task.state,
        task.version,
        JSON.stringify(task),
        task.createdAt,
        task.updatedAt,
      );
      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts(" +
        "admission_id, jti, task_id, tenant_id, project_id, principal_id, action, resource_digest, " +
        "task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, " +
        "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
        "issued_at, expires_at, key_id, grant_digest, created_at) " +
        "VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        admission.admissionId,
        admission.jti,
        admission.taskId,
        admission.tenantId,
        admission.projectId,
        admission.principalId,
        admission.action,
        admission.resourceDigest,
        admission.taskDigest,
        admission.idempotencyKeyDigest,
        admission.inputHash,
        admission.membershipId,
        admission.membershipVersion,
        admission.policyScopeEpoch,
        admission.policyRuleVersion,
        admission.policyRuleResourceDigest,
        admission.policyDecisionId,
        admission.issuedAt,
        admission.expiresAt,
        admission.keyId,
        admission.grantDigest,
        admission.createdAt,
      );
    });

    const receipt = await stub.getTerminalTaskReceipt({ taskId, tenantId, projectId });
    expect(receipt).toMatchObject({
      found: true,
      valid: false,
      terminal: false,
      reason: "TASK_COMPLETION_REVIEW_RECEIPT_MISSING",
    });
    expect(receipt).not.toHaveProperty("receiptDigest");
    await expect(stub.getTerminalTaskReceipt({
      taskId,
      tenantId: "tenant-substituted",
      projectId,
    })).resolves.toMatchObject({ found: false, valid: false, terminal: false });
  });
});

it("applies schema v30 Registry Claim intent and receipt storage idempotently with immutable triggers", async () => {
  const ledger = ledgerFor("readiness-v30-registry-claim-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();
    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 30",
    ).toArray();
    const tables = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN (" +
      "'orchestrator_registry_claim_intents','orchestrator_registry_claim_receipts')",
    ).toArray();
    const triggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'orchestrator_registry_claim_intents_no_update','orchestrator_registry_claim_intents_no_delete'," +
      "'orchestrator_registry_claim_intents_no_replace','orchestrator_registry_claim_intents_insert_guard'," +
      "'orchestrator_registry_claim_receipts_no_update','orchestrator_registry_claim_receipts_no_delete'," +
      "'orchestrator_registry_claim_receipts_no_replace','orchestrator_registry_claim_receipts_insert_guard')",
    ).toArray();
    expect(migrationRows).toHaveLength(1);
    expect(tables).toHaveLength(2);
    expect(triggers).toHaveLength(8);
    expect(instance.ping()).toMatchObject({
      ok: true,
      schemaVersion: 33,
      storage: {
        requiredTables: true, registryClaimIntegrity: true, registryClaimAuditIntegrity: true,
        taskAdmissionReceiptIntegrity: true,
      },
    });
  });
});

it("upgrades the v30 Registry Claim guard so claims can precede Task Admission", async () => {
  const ledger = ledgerFor("readiness-v31-registry-claim-before-task-admission");
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version = 31");
    sql.exec("DROP TRIGGER IF EXISTS orchestrator_registry_claim_intents_insert_guard");
    sql.exec(`
      CREATE TRIGGER orchestrator_registry_claim_intents_insert_guard
      BEFORE INSERT ON orchestrator_registry_claim_intents
      WHEN NOT EXISTS (
        SELECT 1 FROM orchestrator_tasks t
        INNER JOIN orchestrator_task_admission_receipts a
          ON a.task_id=t.task_id AND a.tenant_id=t.tenant_id AND a.project_id=t.project_id
        WHERE t.task_id=NEW.task_id AND t.tenant_id=NEW.tenant_id AND t.project_id=NEW.project_id
      )
      BEGIN SELECT RAISE(ABORT, 'REGISTRY_CLAIM_INTENT_REQUIRES_ADMITTED_TASK'); END
    `);
    instance.ensureSchema();
    const marker = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version = 31",
    ).toArray();
    const trigger = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='orchestrator_registry_claim_intents_insert_guard'",
    ).one().sql;
    expect(marker).toHaveLength(1);
    expect(trigger).toContain("pa-");
    expect(trigger).not.toContain("orchestrator_task_admission_receipts");
    expect(instance.ping()).toMatchObject({
      ok: true,
      schemaVersion: 33,
      storage: { registryClaimIntegrity: true, taskAdmissionReceiptIntegrity: true },
    });
  });
});

const registryClaimTriggerNames = [
  "orchestrator_registry_claim_intents_no_update",
  "orchestrator_registry_claim_intents_no_delete",
  "orchestrator_registry_claim_intents_no_replace",
  "orchestrator_registry_claim_intents_insert_guard",
  "orchestrator_registry_claim_receipts_no_update",
  "orchestrator_registry_claim_receipts_no_delete",
  "orchestrator_registry_claim_receipts_no_replace",
  "orchestrator_registry_claim_receipts_insert_guard",
];

it.each(registryClaimTriggerNames)(
  "fails readiness when Registry Claim trigger %s is replaced by a same-name no-op",
  async triggerName => {
    const ledger = ledgerFor("readiness-v30-weak-" + triggerName);
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER " + triggerName);
      sql.exec(
        "CREATE TRIGGER " + triggerName +
        " BEFORE INSERT ON orchestrator_registry_claim_intents BEGIN SELECT 1; END",
      );
      const status = instance.ping();
      expect(status.ok).toBe(false);
      expect(status.storage.registryClaimIntegrity).toBe(false);
      expect(() => instance.ensureSchema()).toThrow();
    });
  },
);

it("applies schema v33 Registry Reservation receipts idempotently with exact append-only guards", async () => {
  const ledger = ledgerFor("readiness-v33-registry-reservation-receipt-migration");
  await runInDurableObject(ledger, async instance => {
    instance.ensureSchema();
    instance.ensureSchema();
    const sql = instance.ctx.storage.sql;
    const migrationRows = sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version=33",
    ).toArray();
    const tableRows = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_registry_reservation_receipts'",
    ).toArray();
    const columns = sql.exec(
      "PRAGMA table_info(orchestrator_registry_reservation_receipts)",
    ).toArray().map(column => column.name);
    const triggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_registry_reservation_receipts_no_update'," +
        "'orchestrator_registry_reservation_receipts_no_delete'," +
        "'orchestrator_registry_reservation_receipts_no_replace'," +
        "'orchestrator_registry_reservation_receipts_insert_guard')",
    ).toArray();
    expect(migrationRows).toHaveLength(1);
    expect(tableRows).toHaveLength(1);
    expect(columns).toEqual([
      "admission_id", "task_id", "tenant_id", "project_id",
      "directory_reservation_json", "directory_reservation_digest",
      "ledger_claim_receipt_json", "ledger_claim_receipt_digest", "recorded_at",
    ]);
    expect(triggers).toHaveLength(4);
    expectRegistryReservationReceiptReady(instance);
  });
});

it("rolls back the entire schema-v33 Registry Reservation migration when its marker cannot be written", async () => {
  const ledger = ledgerFor("readiness-v33-registry-reservation-receipt-rollback");
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("DROP TABLE orchestrator_registry_reservation_receipts");
    sql.exec("DELETE FROM orchestrator_schema_migrations WHERE version=33");
    sql.exec(`
      CREATE TRIGGER reject_v33_registry_receipt_marker
      BEFORE INSERT ON orchestrator_schema_migrations
      WHEN NEW.version=33
      BEGIN SELECT RAISE(ABORT, 'FORCED_V33_MARKER_FAILURE'); END
    `);

    expect(() => instance.ensureSchema()).toThrow(/FORCED_V33_MARKER_FAILURE/);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_registry_reservation_receipts'",
    ).toArray()).toHaveLength(0);
    expect(sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'orchestrator_registry_reservation_receipts_%'",
    ).toArray()).toHaveLength(0);
    expect(sql.exec(
      "SELECT version FROM orchestrator_schema_migrations WHERE version=33",
    ).toArray()).toHaveLength(0);

    sql.exec("DROP TRIGGER reject_v33_registry_receipt_marker");
    instance.ensureSchema();
    expectRegistryReservationReceiptReady(instance);
  });
});

it("rejects a schema-v33 Registry Reservation table with weakened constraints", async () => {
  const ledger = ledgerFor("readiness-v33-registry-reservation-weak-table");
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("DROP TABLE orchestrator_registry_reservation_receipts");
    sql.exec(`
      CREATE TABLE orchestrator_registry_reservation_receipts (
        admission_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        directory_reservation_json TEXT NOT NULL,
        directory_reservation_digest TEXT NOT NULL,
        ledger_claim_receipt_json TEXT NOT NULL,
        ledger_claim_receipt_digest TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      )
    `);

    expect(() => instance.ensureSchema())
      .toThrow(/Registry Reservation receipt integrity check failed/);
    const status = instance.ping();
    expect(status.ok).toBe(false);
    expect(status.storage.registryReservationReceiptIntegrity).toBe(false);
  });
});

it("fails readiness when a schema-v33 Registry Reservation append-only trigger is replaced by a no-op", async () => {
  const ledger = ledgerFor("readiness-v33-registry-reservation-weak-trigger");
  await runInDurableObject(ledger, async instance => {
    const sql = instance.ctx.storage.sql;
    sql.exec("DROP TRIGGER orchestrator_registry_reservation_receipts_no_update");
    sql.exec(`
      CREATE TRIGGER orchestrator_registry_reservation_receipts_no_update
      BEFORE UPDATE ON orchestrator_registry_reservation_receipts
      BEGIN SELECT 1; END
    `);
    const status = instance.ping();
    expect(status.ok).toBe(false);
    expect(status.storage.registryReservationReceiptIntegrity).toBe(false);
  });
});

