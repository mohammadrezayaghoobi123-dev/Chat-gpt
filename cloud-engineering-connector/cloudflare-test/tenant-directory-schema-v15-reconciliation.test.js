import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function rewindRegistryTerminalAckV19(sql) {
  for (const name of [
    "tenant_directory_registry_terminal_ack_receipts_no_update",
    "tenant_directory_registry_terminal_ack_receipts_no_delete",
    "tenant_directory_registry_terminal_ack_receipts_no_replace",
    "tenant_directory_registry_terminal_ack_receipts_insert_guard",
    "tenant_directory_registry_operation_scope_locks_no_delete",
    "tenant_directory_registry_admission_reservations_outbox_fence",
  ]) {
    sql.exec("DROP TRIGGER IF EXISTS " + name);
  }
  sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_terminal_ack_receipts");
  sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=19");
}

async function directoryFor(tenantId) {
  return env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
}

async function expectSchemaCorruptAfterMutation(tenantId, mutation) {
  const stub = await directoryFor(tenantId);
  await runInDurableObject(stub, instance => mutation(instance.ctx.storage.sql));
  await expect(
    runInDurableObject(stub, instance => instance.ensureSchema()),
  ).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCHEMA_CORRUPT" });
}

async function schemaState(stub) {
  return runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const version = Number(sql.exec(
      "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
    ).one().version ?? 0);
    const outboxColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_outbox)",
    ).toArray().map(row => row.name);
    const claimEvents = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_claim_events'",
    ).one().count);
    const eventColumns = sql.exec(
      "PRAGMA table_info(tenant_directory_registry_operation_claim_events)",
    ).toArray().map(row => row.name);
    const quarantineSnapshots = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_claim_migration_quarantine'",
    ).one().count);
    return { version, outboxColumns, claimEvents, eventColumns, quarantineSnapshots };
  });
}

async function readPr631RollbackState(stub) {
  return runInDurableObject(stub, instance => {
    const sql = instance.ctx.storage.sql;
    const claimEvents = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_operation_claim_events'",
    ).one().count);
    const claimEventRows = claimEvents === 1
      ? Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events").one().count)
      : 0;
    const claimEventViews = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='view' AND name='tenant_directory_registry_operation_claim_events'",
    ).one().count);
    const quarantineSnapshotViews = Number(sql.exec(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='view' AND name='tenant_directory_registry_claim_migration_quarantine'",
    ).one().count);
    return {
      version: Number(sql.exec(
        "SELECT MAX(version) AS version FROM tenant_directory_schema_migrations",
      ).one().version ?? 0),
      outboxColumns: sql.exec(
        "PRAGMA table_info(tenant_directory_registry_operation_outbox)",
      ).toArray().map(row => row.name),
      claimEvents,
      claimEventRows,
      claimEventViews,
      quarantineSnapshotViews,
      quarantineSnapshots: Number(sql.exec(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='tenant_directory_registry_claim_migration_quarantine'",
      ).one().count),
      row: sql.exec(
        "SELECT delivery_state, claim_request_id, claim_request_digest, claim_assertion_jti, lease_until, last_error_code " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id='outbox-legacy-631'",
      ).one(),
    };
  });
}

describe("TenantDirectory schema v15 reconciliation", () => {
  it("preserves v13 lease and digestless legacy claim evidence through v16", async () => {
    const stub = await directoryFor("tenant-v13-lease-prequarantine-snapshot");
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=17");
      sql.exec(
        "INSERT INTO tenant_directory_registry_operations(" +
        "operation_id, tenant_id, environment, operation_type, scheduler_namespace, scheduled_window, " +
        "project_id, task_id, request_digest, acceptance_id, audit_event_id, created_at) " +
        "VALUES(?, ?, 'staging', 'scheduled_job', 'scheduler-v1', 'window-v13-lease', ?, ?, ?, ?, ?, ?)",
        "op-v13-lease", "tenant-v13-lease-prequarantine-snapshot", "project-v13", "task-v13",
        "d".repeat(64), "acceptance-v13-lease", "audit-v13-lease", 1000,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_attempts(" +
        "operation_id, attempt_number, tenant_id, environment, permit_id, permit_jti, request_digest, " +
        "tenant_revision, pause_epoch, policy_version, permit_key_policy_revision, signing_key_id, issued_at, expires_at, created_at) " +
        "VALUES(?, 1, ?, 'staging', ?, ?, ?, 1, 0, 'policy-v1', 1, 'key-v13', 1000, 9000, 1000)",
        "op-v13-lease", "tenant-v13-lease-prequarantine-snapshot", "permit-v13-lease", "jti-v13-lease", "d".repeat(64),
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_outbox(" +
        "outbox_id, operation_id, attempt_number, tenant_id, environment, delivery_state, " +
        "claim_generation, attempt_count, next_attempt_at, lease_until, last_error_code, created_at, updated_at) " +
        "VALUES(?, ?, 1, ?, 'staging', 'LEASED', 1, 1, 1000, 5000, NULL, 1000, 1000)",
        "outbox-v13-lease", "op-v13-lease", "tenant-v13-lease-prequarantine-snapshot",
      );

      // Reconstruct the v13 layout: Registry claim identity and dedicated
      // claim-event/quarantine storage are introduced by later migrations.
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_outbox_update_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_replace");
      sql.exec("DROP TABLE tenant_directory_registry_claim_migration_quarantine");
      sql.exec("DROP TABLE tenant_directory_registry_operation_claim_events");
      // Reconstruct an older intermediate v13 event table whose rows predate
      // request_digest. The v14 migration must add the column without deriving
      // claim evidence from the immutable operation root.
      sql.exec(
        "CREATE TABLE tenant_directory_registry_operation_claim_events (" +
        "claim_event_id TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, operation_id TEXT NOT NULL, " +
        "attempt_number INTEGER NOT NULL, tenant_id TEXT NOT NULL, environment TEXT NOT NULL, " +
        "claim_request_id TEXT NOT NULL, claim_principal TEXT NOT NULL CHECK(claim_principal='orchestrator-ledger'), " +
        "claim_generation INTEGER NOT NULL, lease_until INTEGER NOT NULL, " +
        "event_type TEXT NOT NULL, created_at INTEGER NOT NULL)",
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_claim_events(" +
        "claim_event_id, outbox_id, operation_id, attempt_number, tenant_id, environment, " +
        "claim_request_id, claim_principal, claim_generation, lease_until, event_type, created_at) " +
        "VALUES(?, ?, ?, 1, ?, 'staging', ?, 'orchestrator-ledger', 1, 5000, 'registry.outbox.claimed', 900)",
        "event-v13-legacy-no-digest", "outbox-v13-lease", "op-v13-lease",
        "tenant-v13-lease-prequarantine-snapshot", "claim-v13-legacy",
      );
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_request_unique");
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_jti_unique");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_request_digest");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_assertion_jti");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_principal");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_request_id");
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (14, 15, 16, 17)");
    });

    const before = await schemaState(stub);
    expect(before.version).toBe(13);
    expect(before.outboxColumns).not.toEqual(expect.arrayContaining([
      "claim_request_id",
      "claim_principal",
      "claim_request_digest",
      "claim_assertion_jti",
    ]));
    expect(before.claimEvents).toBe(1);
    expect(before.eventColumns).not.toContain("request_digest");
    expect(before.quarantineSnapshots).toBe(0);

    await runInDurableObject(stub, instance => instance.ensureSchema());

    const after = await schemaState(stub);
    expect(after.version).toBe(17);
    const migrated = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_generation, attempt_count, lease_until, last_error_code " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id='outbox-v13-lease'",
      ).one(),
      snapshots: instance.ctx.storage.sql.exec(
        "SELECT source_schema_version, snapshot_fidelity, observed_state, snapshot_json " +
        "FROM tenant_directory_registry_claim_migration_quarantine WHERE outbox_id='outbox-v13-lease' ORDER BY source_schema_version",
      ).toArray(),
      claimEvents: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events WHERE outbox_id='outbox-v13-lease'",
      ).one().count),
      legacyEvent: instance.ctx.storage.sql.exec(
        "SELECT request_digest, claim_principal, claim_assertion_jti, provenance_status " +
        "FROM tenant_directory_registry_operation_claim_events WHERE claim_event_id='event-v13-legacy-no-digest'",
      ).one(),
    }));
    expect(migrated.row).toMatchObject({
      delivery_state: "OPERATOR_HOLD",
      claim_generation: 1,
      attempt_count: 1,
      lease_until: null,
      last_error_code: "CLAIM_OWNER_UNVERIFIED",
    });
    expect(migrated.claimEvents).toBe(1);
    expect(migrated.legacyEvent).toMatchObject({
      request_digest: null,
      claim_principal: "orchestrator-ledger",
      claim_assertion_jti: null,
      provenance_status: "LEGACY_UNVERIFIED",
    });
    expect(migrated.snapshots).toHaveLength(2);
    expect(migrated.snapshots[0]).toMatchObject({
      source_schema_version: 14,
      snapshot_fidelity: "PRE_QUARANTINE",
      observed_state: "LEASED",
    });
    expect(migrated.snapshots[0].snapshot_json).toContain('"lease_until":5000');
    expect(migrated.snapshots[0].snapshot_json).toContain('"claim_event_id":"event-v13-legacy-no-digest"');
    expect(migrated.snapshots[0].snapshot_json).toContain('"request_digest":null');
    expect(migrated.snapshots[1]).toMatchObject({
      source_schema_version: 15,
      snapshot_fidelity: "POST_QUARANTINE_OBSERVATION",
      observed_state: "OPERATOR_HOLD",
    });
  });

  it("upgrades the PR #618 v14 shape through v15/v16 and remains restart-safe", async () => {
    const stub = await directoryFor("tenant-v15-618-shape");
    // Durable Object construction applies the current schema first. Reconstruct
    // the audited PR #618 v14 layout explicitly, then remove the v15/v16 markers.
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=17");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_outbox_update_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_replace");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_claim_events DROP COLUMN provenance_status");
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_request_unique");
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_jti_unique");
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_claim_events_by_jti");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_request_digest");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_assertion_jti");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_claim_events DROP COLUMN claim_assertion_jti");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (15, 16, 17)");

      // Seed one historical PR #618 claim event. Its principal and digest are
      // preserved, but its missing JTI must remain explicitly unverified.
      sql.exec(
        "INSERT INTO tenant_directory_registry_operations(" +
        "operation_id, tenant_id, environment, operation_type, scheduler_namespace, scheduled_window, " +
        "project_id, task_id, request_digest, acceptance_id, audit_event_id, created_at) " +
        "VALUES(?, ?, 'staging', 'scheduled_job', 'scheduler-v1', 'window-legacy-618', ?, ?, ?, ?, ?, ?)",
        "op-v15-legacy-618", "tenant-v15-618-shape", "project-legacy-618", "task-legacy-618",
        "c".repeat(64), "acceptance-legacy-618", "audit-legacy-618", 1000,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_attempts(" +
        "operation_id, attempt_number, tenant_id, environment, permit_id, permit_jti, request_digest, " +
        "tenant_revision, pause_epoch, policy_version, permit_key_policy_revision, signing_key_id, issued_at, expires_at, created_at) " +
        "VALUES(?, 1, ?, 'staging', ?, ?, ?, 1, 0, 'policy-v1', 1, 'key-legacy', 1000, 2000, 1000)",
        "op-v15-legacy-618", "tenant-v15-618-shape", "permit-legacy-618", "jti-legacy-618", "c".repeat(64),
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_outbox(" +
        "outbox_id, operation_id, attempt_number, tenant_id, environment, delivery_state, " +
        "claim_generation, attempt_count, next_attempt_at, lease_until, last_error_code, created_at, updated_at, " +
        "claim_request_id, claim_principal) " +
        "VALUES(?, ?, 1, ?, 'staging', 'LEASED', 1, 1, 1000, 5000, NULL, 1000, 1000, ?, 'orchestrator-ledger')",
        "outbox-legacy-618", "op-v15-legacy-618", "tenant-v15-618-shape", "claim-request-legacy-618",
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_claim_events(" +
        "claim_event_id, outbox_id, operation_id, attempt_number, tenant_id, environment, request_digest, " +
        "claim_request_id, claim_principal, claim_generation, lease_until, event_type, created_at) " +
        "VALUES(?, ?, ?, 1, ?, 'staging', ?, ?, 'orchestrator-ledger', 1, 5000, 'registry.outbox.claimed', 1000)",
        "event-legacy-618", "outbox-legacy-618", "op-v15-legacy-618", "tenant-v15-618-shape",
        "c".repeat(64), "claim-request-legacy-618",
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operations(" +
        "operation_id, tenant_id, environment, operation_type, scheduler_namespace, scheduled_window, " +
        "project_id, task_id, request_digest, acceptance_id, audit_event_id, created_at) " +
        "VALUES(?, ?, 'staging', 'scheduled_job', 'scheduler-v1', 'window-legacy-618-mismatch', ?, ?, ?, ?, ?, ?)",
        "op-v15-legacy-618-mismatch", "tenant-v15-618-shape", "project-legacy-618-mismatch", "task-legacy-618-mismatch",
        "d".repeat(64), "acceptance-legacy-618-mismatch", "audit-legacy-618-mismatch", 1001,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_attempts(" +
        "operation_id, attempt_number, tenant_id, environment, permit_id, permit_jti, request_digest, " +
        "tenant_revision, pause_epoch, policy_version, permit_key_policy_revision, signing_key_id, issued_at, expires_at, created_at) " +
        "VALUES(?, 1, ?, 'staging', ?, ?, ?, 1, 0, 'policy-v1', 1, 'key-legacy', 1001, 2001, 1001)",
        "op-v15-legacy-618-mismatch", "tenant-v15-618-shape", "permit-legacy-618-mismatch", "jti-legacy-618-mismatch", "d".repeat(64),
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_outbox(" +
        "outbox_id, operation_id, attempt_number, tenant_id, environment, delivery_state, " +
        "claim_generation, attempt_count, next_attempt_at, lease_until, last_error_code, created_at, updated_at, " +
        "claim_request_id, claim_principal) " +
        "VALUES(?, ?, 1, ?, 'staging', 'LEASED', 1, 1, 1000, 5000, NULL, 1001, 1001, ?, 'orchestrator-ledger')",
        "outbox-legacy-618-mismatch", "op-v15-legacy-618-mismatch", "tenant-v15-618-shape",
        "claim-request-outbox-618-mismatch",
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_claim_events(" +
        "claim_event_id, outbox_id, operation_id, attempt_number, tenant_id, environment, request_digest, " +
        "claim_request_id, claim_principal, claim_generation, lease_until, event_type, created_at) " +
        "VALUES(?, ?, ?, 1, ?, 'staging', ?, ?, 'orchestrator-ledger', 1, 5000, 'registry.outbox.claimed', 1001)",
        "event-legacy-618-mismatch", "outbox-legacy-618-mismatch", "op-v15-legacy-618-mismatch", "tenant-v15-618-shape",
        "d".repeat(64), "claim-request-event-618-wrong",
      );
    });
    const before = await schemaState(stub);
    expect(before.version).toBe(14);

    // Failure injection at the exact-match legacy digest-backfill statement.
    // The trigger blocks only the outbox row with the matching historical
    // request ID; no v15 column, event JTI, quarantine row, or marker may leak.
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_directory_test_block_v15_digest_backfill " +
        "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
        "WHEN OLD.outbox_id='outbox-legacy-618' AND OLD.delivery_state='LEASED' " +
        "AND NEW.delivery_state='LEASED' AND NEW.claim_request_id=OLD.claim_request_id " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_FORCE_V15_DIGEST_BACKFILL'); END",
      );
    });
    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow("TEST_FORCE_V15_DIGEST_BACKFILL");
    expect(await schemaState(stub)).toEqual(before);
    const digestBackfillRollback = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_request_id, claim_principal, lease_until, last_error_code " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id='outbox-legacy-618'",
      ).one(),
      event: instance.ctx.storage.sql.exec(
        "SELECT request_digest, claim_request_id, claim_principal FROM tenant_directory_registry_operation_claim_events " +
        "WHERE claim_event_id='event-legacy-618'",
      ).one(),
    }));
    expect(digestBackfillRollback.row).toMatchObject({
      delivery_state: "LEASED",
      claim_request_id: "claim-request-legacy-618",
      claim_principal: "orchestrator-ledger",
      lease_until: 5000,
      last_error_code: null,
    });
    expect(digestBackfillRollback.event).toMatchObject({
      request_digest: "c".repeat(64),
      claim_request_id: "claim-request-legacy-618",
      claim_principal: "orchestrator-ledger",
    });
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_directory_test_block_v15_digest_backfill");
    });

    await runInDurableObject(stub, instance => instance.ensureSchema());
    const afterFirstBoot = await schemaState(stub);
    expect(afterFirstBoot.version).toBe(17);
    expect(afterFirstBoot.outboxColumns).toEqual(expect.arrayContaining([
      "claim_request_id",
      "claim_request_digest",
      "claim_assertion_jti",
      "claim_principal",
    ]));
    expect(afterFirstBoot.claimEvents).toBe(1);
    expect(afterFirstBoot.eventColumns).toContain("provenance_status");
    const historicalEvent = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT request_digest, claim_principal, claim_assertion_jti, provenance_status " +
      "FROM tenant_directory_registry_operation_claim_events WHERE claim_event_id='event-legacy-618'",
    ).toArray()[0]);
    expect(historicalEvent).toMatchObject({
      request_digest: "c".repeat(64),
      claim_principal: "orchestrator-ledger",
      claim_assertion_jti: null,
      provenance_status: "LEGACY_UNVERIFIED",
    });
    const exactDigestBackfill = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT claim_request_digest FROM tenant_directory_registry_operation_outbox WHERE outbox_id='outbox-legacy-618'",
    ).one());
    expect(exactDigestBackfill.claim_request_digest).toBe("c".repeat(64));
    const mismatchedDigestBackfill = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_request_digest, last_error_code FROM tenant_directory_registry_operation_outbox " +
        "WHERE outbox_id='outbox-legacy-618-mismatch'",
      ).one(),
      event: instance.ctx.storage.sql.exec(
        "SELECT claim_request_id, request_digest FROM tenant_directory_registry_operation_claim_events " +
        "WHERE claim_event_id='event-legacy-618-mismatch'",
      ).one(),
      snapshot: instance.ctx.storage.sql.exec(
        "SELECT snapshot_json FROM tenant_directory_registry_claim_migration_quarantine " +
        "WHERE outbox_id='outbox-legacy-618-mismatch' AND source_schema_version=14",
      ).one(),
    }));
    expect(mismatchedDigestBackfill.row).toMatchObject({
      delivery_state: "OPERATOR_HOLD",
      claim_request_digest: null,
      last_error_code: "CLAIM_OWNER_UNVERIFIED",
    });
    expect(mismatchedDigestBackfill.event).toMatchObject({
      claim_request_id: "claim-request-event-618-wrong",
      request_digest: "d".repeat(64),
    });
    expect(mismatchedDigestBackfill.snapshot.snapshot_json).toContain('"claim_request_digest":null');
    expect(mismatchedDigestBackfill.snapshot.snapshot_json).toContain('"claim_request_id":"claim-request-event-618-wrong"');
    const preQuarantine = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT source_schema_version, snapshot_fidelity, observed_state, snapshot_json " +
      "FROM tenant_directory_registry_claim_migration_quarantine WHERE outbox_id='outbox-legacy-618' AND source_schema_version=14",
    ).toArray()[0]);
    expect(preQuarantine).toMatchObject({
      source_schema_version: 14,
      snapshot_fidelity: "PRE_QUARANTINE",
      observed_state: "LEASED",
    });
    expect(preQuarantine.snapshot_json).toContain('"lease_until":5000');
    expect(preQuarantine.snapshot_json).toContain('"claim_assertion_jti":null');
    expect(preQuarantine.snapshot_json).toContain('"claim_event_id":"event-legacy-618"');
    expect(preQuarantine.snapshot_json).toContain('"request_digest":"' + "c".repeat(64) + '"');
    await expect(runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "UPDATE tenant_directory_registry_claim_migration_quarantine SET snapshot_json='{}' " +
      "WHERE outbox_id='outbox-legacy-618' AND source_schema_version=14",
    ))).rejects.toThrow("TENANT_DIRECTORY_REGISTRY_CLAIM_QUARANTINE_IMMUTABLE");
    expect(afterFirstBoot.quarantineSnapshots).toBe(1);

    await runInDurableObject(stub, instance => instance.ensureSchema());
    const afterRestart = await schemaState(stub);
    expect(afterRestart).toEqual(afterFirstBoot);
  });

  it("rejects v15 startup when an append-only claim-event guard is missing", async () => {
    await expectSchemaCorruptAfterMutation("tenant-v15-missing-startup-guard", sql => {
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_no_update");
    });
  });

  it("rejects v15 startup when a claim JTI uniqueness index is missing", async () => {
    await expectSchemaCorruptAfterMutation("tenant-v15-missing-startup-index", sql => {
      sql.exec("DROP INDEX tenant_directory_registry_claim_events_by_jti");
    });
  });

  it("rejects startup when a required claim index name has the wrong definition", async () => {
    await expectSchemaCorruptAfterMutation("tenant-v16-wrong-claim-index-definition", sql => {
      sql.exec("DROP INDEX tenant_directory_registry_claim_events_by_jti");
      sql.exec(
        "CREATE INDEX tenant_directory_registry_claim_events_by_jti " +
        "ON tenant_directory_registry_operation_claim_events(outbox_id)",
      );
    });
  });

  it("rejects startup when an append-only trigger name has the wrong definition", async () => {
    await expectSchemaCorruptAfterMutation("tenant-v16-wrong-claim-trigger-definition", sql => {
      sql.exec("DROP TRIGGER tenant_directory_registry_operation_claim_events_no_update");
      sql.exec(
        "CREATE TRIGGER tenant_directory_registry_operation_claim_events_no_update " +
        "BEFORE UPDATE ON tenant_directory_registry_operation_claim_events BEGIN SELECT 1; END",
      );
    });
  });

  it("rejects v16 startup when an immutable quarantine snapshot guard is missing", async () => {
    await expectSchemaCorruptAfterMutation("tenant-v16-missing-quarantine-guard", sql => {
      sql.exec("DROP TRIGGER tenant_directory_registry_claim_migration_quarantine_no_delete");
    });
  });

  it("rejects a mixed v14 claim layout without advancing the schema marker", async () => {
    const stub = await directoryFor("tenant-v15-unknown-mixed-shape");
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=17");
      // This hybrid combines PR #618's persisted principal with PR #631's
      // outbox digest/JTI, but has no append-only event table. It matches
      // neither audited v14 contract and must fail closed before DDL.
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_replace");
      sql.exec("DROP TABLE tenant_directory_registry_claim_migration_quarantine");
      sql.exec("DROP TABLE tenant_directory_registry_operation_claim_events");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (15, 16, 17)");
    });

    const before = await schemaState(stub);
    expect(before.version).toBe(14);
    expect(before.outboxColumns).toEqual(expect.arrayContaining([
      "claim_request_id",
      "claim_request_digest",
      "claim_assertion_jti",
      "claim_principal",
    ]));
    expect(before.claimEvents).toBe(0);
    expect(before.quarantineSnapshots).toBe(0);

    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCHEMA_CORRUPT" });

    const after = await schemaState(stub);
    expect(after.version).toBe(14);
    expect(after.claimEvents).toBe(0);
    expect(after.quarantineSnapshots).toBe(0);
    expect(after.outboxColumns).toEqual(before.outboxColumns);
  });

  it("normalizes the PR #631 v14 shape without inventing claim provenance and records its quarantine snapshot", async () => {
    const stub = await directoryFor("tenant-v15-631-shape");
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=17");
      // Reconstruct the materially different PR #631 v14 schema contract:
      // request digest and assertion JTI exist on the outbox, while the
      // principal column and dedicated append-only claim-event table do not.
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_outbox_update_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_operation_claim_events_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_claim_migration_quarantine_no_replace");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_claim_migration_quarantine");
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_request_unique");
      sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_jti_unique");
      sql.exec("DROP TABLE tenant_directory_registry_operation_claim_events");
      sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_principal");
      rewindRegistryTerminalAckV19(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (15, 16, 17)");
      sql.exec(
        "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_request_unique " +
        "ON tenant_directory_registry_operation_outbox(tenant_id, claim_request_id) WHERE claim_request_id IS NOT NULL",
      );
      sql.exec(
        "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_jti_unique " +
        "ON tenant_directory_registry_operation_outbox(claim_assertion_jti) WHERE claim_assertion_jti IS NOT NULL",
      );
      sql.exec(
        "CREATE TRIGGER tenant_directory_registry_operation_outbox_update_guard " +
        "BEFORE UPDATE ON tenant_directory_registry_operation_outbox " +
        "BEGIN SELECT RAISE(ABORT, 'TENANT_DIRECTORY_REGISTRY_OUTBOX_TRANSITION_INVALID'); END",
      );

      // Seed a real legacy claim row. PR #631 has request digest and assertion
      // JTI, but no persisted principal or append-only per-generation evidence.
      sql.exec(
        "INSERT INTO tenant_directory_registry_operations(" +
        "operation_id, tenant_id, environment, operation_type, scheduler_namespace, scheduled_window, " +
        "project_id, task_id, request_digest, acceptance_id, audit_event_id, created_at) " +
        "VALUES(?, ?, 'staging', 'scheduled_job', 'scheduler-v1', 'window-legacy-1', ?, ?, ?, ?, ?, ?)",
        "op-v15-legacy-631", "tenant-v15-631-shape", "project-legacy", "task-legacy",
        "a".repeat(64), "acceptance-legacy-631", "audit-legacy-631", 1000,
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_attempts(" +
        "operation_id, attempt_number, tenant_id, environment, permit_id, permit_jti, request_digest, " +
        "tenant_revision, pause_epoch, policy_version, permit_key_policy_revision, signing_key_id, issued_at, expires_at, created_at) " +
        "VALUES(?, 1, ?, 'staging', ?, ?, ?, 1, 0, 'policy-v1', 1, 'key-legacy', 1000, 2000, 1000)",
        "op-v15-legacy-631", "tenant-v15-631-shape", "permit-legacy-631", "jti-legacy-631",
        "a".repeat(64),
      );
      sql.exec(
        "INSERT INTO tenant_directory_registry_operation_outbox(" +
        "outbox_id, operation_id, attempt_number, tenant_id, environment, delivery_state, " +
        "claim_generation, attempt_count, next_attempt_at, lease_until, last_error_code, created_at, updated_at, " +
        "claim_request_id, claim_request_digest, claim_assertion_jti) " +
        "VALUES(?, ?, 1, ?, 'staging', 'LEASED', 1, 1, 1000, 5000, NULL, 1000, 1000, ?, ?, ?)",
        "outbox-legacy-631", "op-v15-legacy-631", "tenant-v15-631-shape",
        "claim-request-legacy-631", "b".repeat(64), "claim-jti-legacy-631",
      );
    });

    const originalV14State = await readPr631RollbackState(stub);

    // DDL failpoint 1: a same-name view makes CREATE TABLE IF NOT EXISTS a
    // no-op. Later v15 schema/index validation must fail and roll back every
    // preceding column/table mutation without losing the source lease.
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "CREATE VIEW tenant_directory_registry_operation_claim_events AS " +
        "SELECT NULL AS claim_event_id, NULL AS outbox_id, NULL AS operation_id, " +
        "NULL AS attempt_number, NULL AS tenant_id, NULL AS environment, NULL AS request_digest, " +
        "NULL AS claim_request_id, NULL AS claim_principal, NULL AS claim_generation, " +
        "NULL AS lease_until, NULL AS event_type, NULL AS created_at, NULL AS claim_assertion_jti " +
        "WHERE 0",
      );
    });
    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow();
    const eventTableDdlRollback = await readPr631RollbackState(stub);
    expect(eventTableDdlRollback).toMatchObject({
      version: 14,
      claimEvents: 0,
      claimEventRows: 0,
      claimEventViews: 1,
      quarantineSnapshots: 0,
    });
    expect(eventTableDdlRollback.outboxColumns).toEqual(originalV14State.outboxColumns);
    expect(eventTableDdlRollback.row).toEqual(originalV14State.row);
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP VIEW tenant_directory_registry_operation_claim_events");
    });
    expect(await readPr631RollbackState(stub)).toEqual(originalV14State);

    // DDL/DML failpoint 2: the quarantine object name resolves to a view.
    // The v15 snapshot INSERT must fail after its earlier schema work, and the
    // enclosing transaction must restore the exact v14 outbox/event shape.
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "CREATE VIEW tenant_directory_registry_claim_migration_quarantine AS " +
        "SELECT NULL AS snapshot_id, NULL AS outbox_id, NULL AS operation_id, " +
        "NULL AS source_schema_version, NULL AS captured_at, NULL AS snapshot_fidelity, " +
        "NULL AS observed_state, NULL AS snapshot_json WHERE 0",
      );
    });
    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow();
    const quarantineInsertRollback = await readPr631RollbackState(stub);
    expect(quarantineInsertRollback).toMatchObject({
      version: 14,
      claimEvents: 0,
      claimEventRows: 0,
      claimEventViews: 0,
      quarantineSnapshots: 0,
      quarantineSnapshotViews: 1,
    });
    expect(quarantineInsertRollback.outboxColumns).toEqual(originalV14State.outboxColumns);
    expect(quarantineInsertRollback.row).toEqual(originalV14State.row);
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP VIEW tenant_directory_registry_claim_migration_quarantine");
    });
    expect(await readPr631RollbackState(stub)).toEqual(originalV14State);

    // Integrity failpoint: preserve the expected index name but forge its
    // column definition. IF NOT EXISTS cannot repair it, so v15 must reject
    // the in-transaction schema validation and roll back all preceding work.
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX tenant_directory_registry_outbox_claim_request_unique");
      sql.exec(
        "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_request_unique " +
        "ON tenant_directory_registry_operation_outbox(outbox_id)",
      );
    });
    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow("Registry schema v15 claim index definitions are malformed.");
    expect(await readPr631RollbackState(stub)).toEqual(originalV14State);
    const forgedIndex = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='index' " +
      "AND name='tenant_directory_registry_outbox_claim_request_unique'",
    ).one().sql);
    expect(forgedIndex).toContain("(outbox_id)");
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP INDEX tenant_directory_registry_outbox_claim_request_unique");
      sql.exec(
        "CREATE UNIQUE INDEX tenant_directory_registry_outbox_claim_request_unique " +
        "ON tenant_directory_registry_operation_outbox(tenant_id, claim_request_id) " +
        "WHERE claim_request_id IS NOT NULL",
      );
    });
    expect(await readPr631RollbackState(stub)).toEqual(originalV14State);

    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_directory_test_block_v15_quarantine " +
        "BEFORE UPDATE OF delivery_state ON tenant_directory_registry_operation_outbox " +
        "WHEN NEW.delivery_state='OPERATOR_HOLD' " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_FORCE_V15_MIGRATION_ROLLBACK'); END",
      );
    });

    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow("TEST_FORCE_V15_MIGRATION_ROLLBACK");

    const rolledBack = await readPr631RollbackState(stub);
    expect(rolledBack.version).toBe(14);
    expect(rolledBack.outboxColumns).not.toContain("claim_principal");
    // The PR #631 v14 shape has no claim-event table. A failed v15 migration
    // must roll back its table creation and quarantine evidence completely.
    expect(rolledBack.claimEvents).toBe(0);
    expect(rolledBack.claimEventRows).toBe(0);
    expect(rolledBack.quarantineSnapshots).toBe(0);
    expect(rolledBack.row.delivery_state).toBe("LEASED");
    expect(rolledBack.row.claim_request_id).toBe("claim-request-legacy-631");
    expect(rolledBack.row.claim_request_digest).toBe("b".repeat(64));
    expect(rolledBack.row.claim_assertion_jti).toBe("claim-jti-legacy-631");
    expect(rolledBack.row.lease_until).toBe(5000);
    expect(rolledBack.row.last_error_code).toBeNull();

    // Exercise the final v15 transaction boundary as well: fail while writing
    // the v15 migration marker, after all schema, snapshot and outbox changes.
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER tenant_directory_test_block_v15_quarantine");
      sql.exec(
        "CREATE TRIGGER tenant_directory_test_block_v15_marker " +
        "BEFORE INSERT ON tenant_directory_schema_migrations WHEN NEW.version=15 " +
        "BEGIN SELECT RAISE(ABORT, 'TEST_FORCE_V15_MARKER_ROLLBACK'); END",
      );
    });
    await expect(
      runInDurableObject(stub, instance => instance.ensureSchema()),
    ).rejects.toThrow("TEST_FORCE_V15_MARKER_ROLLBACK");
    expect(await readPr631RollbackState(stub)).toEqual(rolledBack);

    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_directory_test_block_v15_marker");
    });
    await runInDurableObject(stub, instance => instance.ensureSchema());
    const normalized = await schemaState(stub);
    expect(normalized.version).toBe(17);
    expect(normalized.outboxColumns).toEqual(expect.arrayContaining([
      "claim_request_id",
      "claim_request_digest",
      "claim_assertion_jti",
      "claim_principal",
    ]));
    expect(normalized.claimEvents).toBe(1);
    const legacyClaim = await runInDurableObject(stub, instance => ({
      row: instance.ctx.storage.sql.exec(
        "SELECT delivery_state, claim_request_id, claim_request_digest, claim_assertion_jti, claim_principal, lease_until, last_error_code " +
        "FROM tenant_directory_registry_operation_outbox WHERE outbox_id=?",
        "outbox-legacy-631",
      ).one(),
      events: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_registry_operation_claim_events WHERE outbox_id=?",
        "outbox-legacy-631",
      ).one().count),
      eventColumns: instance.ctx.storage.sql.exec(
        "PRAGMA table_info(tenant_directory_registry_operation_claim_events)",
      ).toArray().map(row => row.name),
      snapshots: instance.ctx.storage.sql.exec(
        "SELECT source_schema_version, snapshot_fidelity, observed_state, snapshot_json " +
        "FROM tenant_directory_registry_claim_migration_quarantine WHERE outbox_id=? ORDER BY source_schema_version",
        "outbox-legacy-631",
      ).toArray(),
    }));
    expect(legacyClaim.row).toMatchObject({
      delivery_state: "OPERATOR_HOLD",
      claim_request_id: "claim-request-legacy-631",
      claim_request_digest: "b".repeat(64),
      claim_assertion_jti: "claim-jti-legacy-631",
      claim_principal: null,
      lease_until: null,
      last_error_code: "CLAIM_OWNER_UNVERIFIED",
    });
    expect(legacyClaim.events).toBe(0);
    expect(legacyClaim.eventColumns).toContain("provenance_status");
    expect(legacyClaim.snapshots).toHaveLength(2);
    expect(legacyClaim.snapshots[0]).toMatchObject({
      source_schema_version: 14,
      snapshot_fidelity: "PRE_QUARANTINE",
      observed_state: "LEASED",
    });
    expect(legacyClaim.snapshots[0].snapshot_json).toContain('"lease_until":5000');
    expect(legacyClaim.snapshots[0].snapshot_json).toContain('"claim_principal":null');
    expect(legacyClaim.snapshots[1]).toMatchObject({
      source_schema_version: 15,
      snapshot_fidelity: "POST_QUARANTINE_OBSERVATION",
      observed_state: "OPERATOR_HOLD",
    });
    expect(legacyClaim.snapshots[1].snapshot_json).toContain('"lease_until":null');
    expect(legacyClaim.snapshots[1].snapshot_json).toContain('"claim_assertion_jti":"claim-jti-legacy-631"');
  });
});
