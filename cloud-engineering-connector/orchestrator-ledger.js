import { DurableObject } from "cloudflare:workers";
import { transitionTask as transitionTaskCore, TASK_STATES, isTerminalTaskState } from "./orchestrator-core.js";
import { assertAgentRoundLimit } from "./orchestrator-protocol.js";
import { canonicalJson, sha256Canonical, validateMessageEnvelope } from "./orchestrator-protocol.js";
import { verifyOrchestratorWorkerAssertion } from "./orchestrator-worker-identity.js";
import { isReconciliationEvidenceTimeValidAt, verifyReconciliationEvidence } from "./orchestrator-reconciliation-evidence.js";
import { verifyOwnerAssertion } from "./orchestrator-owner-assertion.js";
import { admissionTextDigest, decodeTaskAdmissionGrantClaims, taskAdmissionDigest, taskAdmissionGrantDigest, verifyTaskAdmissionGrant } from "./orchestrator-admission.js";

const SHA256 = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MAX_RECORD_BYTES = 32_768;
const MAX_LEASE_MS = 86_400_000;
const MAX_OUTBOX_ATTEMPTS = 8;
const LEDGER_CLOCK_BACKWARD_TOLERANCE_MS = 5_000;
const ADMISSION_CLOCK_SKEW_SECONDS = 5;
const OUTBOX_RETRY_BASE_MS = 1_000;
const OUTBOX_RETRY_MAX_MS = 900_000;
const SECRET_FIELD = /(?:secret|token|password|credential|api[_-]?key|private[_-]?key)/i;

function fail(message, code = "INVALID_INPUT") {
  return Object.assign(new TypeError(message), { code });
}

function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw fail(field + " must be a valid bounded identifier.");
  }
  return value;
}

function hash(value, field) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw fail(field + " must be a lowercase SHA-256 digest.");
  }
  return value;
}

function timestamp(value, field = "now") {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw fail(field + " must be a positive safe integer.");
  }
  return value;
}

function hasTenantProjectScope(tenantId, projectId) {
  try {
    identifier(tenantId, "tenantId");
    identifier(projectId, "projectId");
    return true;
  } catch {
    return false;
  }
}

async function verifyOrchestratorTaskAssertion(env, workerAssertion, operation, scope) {
  try {
    return await verifyOrchestratorWorkerAssertion(env?.ORCHESTRATOR_LEDGER_VERIFY_PUBLIC_KEYS, workerAssertion, {
      subject: "orchestrator-runtime",
      role: "orchestrator",
      operation,
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      taskId: scope.taskId ?? null,
      actorId: scope.actorId,
      ...(operation === "recordOutboxReceipt" ? {
        eventId: scope.eventId,
        eventType: scope.eventType,
        idempotencyKey: scope.idempotencyKey,
        leaseGeneration: scope.leaseGeneration,
        createdAt: scope.createdAt,
        schemaVersion: scope.schemaVersion,
        envelopeSha256: scope.envelopeSha256,
      } : {}),
      nowMs: scope.now,
    });
  } catch {
    return null;
  }
}

function assertNoSecretFields(value, path = "record") {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) assertNoSecretFields(value[index], path + "[" + index + "]");
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) throw fail(path + " contains a sensitive field.", "SENSITIVE_FIELD_REJECTED");
    assertNoSecretFields(child, path + "." + key);
  }
}

function serializeBounded(value, field) {
  assertNoSecretFields(value, field);
  const serialized = canonicalJson(value);
  if (new TextEncoder().encode(serialized).byteLength > MAX_RECORD_BYTES) {
    throw fail(field + " exceeds the 32 KiB ledger record limit.", "RECORD_TOO_LARGE");
  }
  return serialized;
}

function parseJson(value, field) {
  try {
    return JSON.parse(value);
  } catch {
    throw fail("Stored " + field + " is invalid JSON.", "LEDGER_CORRUPT");
  }
}

function validLeaseMs(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LEASE_MS) {
    throw fail("leaseMs must be an integer between 1 and 86400000.");
  }
}


function advanceLedgerClock(sql, nowMs, clockDomain) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 1 ||
      !(clockDomain === "owner" || clockDomain === "ledger" ||
        (typeof clockDomain === "string" && /^worker:[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(clockDomain)))) {
    return null;
  }
  const previous = sql.exec(
    "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
    clockDomain,
  ).toArray()[0];
  if (previous && nowMs < previous.last_seen_ms - LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
    return null;
  }
  const effectiveNowMs = Math.max(nowMs, previous?.last_seen_ms ?? nowMs);
  sql.exec(
    "INSERT INTO orchestrator_ledger_clock (clock_domain, last_seen_ms) VALUES (?, ?) " +
      "ON CONFLICT(clock_domain) DO UPDATE SET last_seen_ms = MAX(last_seen_ms, excluded.last_seen_ms)",
    clockDomain, effectiveNowMs,
  );
  return effectiveNowMs;
}

function consumeWorkerAssertion(sql, assertion, nowMs) {
  const effectiveNowMs = advanceLedgerClock(sql, nowMs, "worker:" + assertion.subject);
  if (effectiveNowMs === null) return null;
  const nowSeconds = Math.floor(effectiveNowMs / 1000);
  if (assertion.issuedAt > nowSeconds + 5 || assertion.expiresAt < nowSeconds - 5) return null;
  // Retain each issuer's consumed IDs independently; one busy worker must not
  // prune another issuer's replay record from a future clock position.
  sql.exec(
    "DELETE FROM orchestrator_consumed_assertions WHERE subject = ? AND expires_at < ?",
    assertion.subject, nowSeconds - 600,
  );
  const existing = sql.exec(
    "SELECT jti FROM orchestrator_consumed_assertions WHERE jti = ?",
    assertion.jti,
  ).toArray()[0];
  if (existing) return null;
  sql.exec(
    "INSERT INTO orchestrator_consumed_assertions (jti, subject, role, operation, key_id, issued_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    assertion.jti, assertion.subject, assertion.role, assertion.operation,
    assertion.kid, assertion.issuedAt, assertion.expiresAt, nowSeconds,
  );
  return effectiveNowMs;
}

function taskFromRow(row) {
  return row ? parseJson(row.task_json, "task") : null;
}

const CLAIM_FALLBACK_BATCH_SIZE = 32;
const RECONCILIATION_EVIDENCE_RETENTION_MS = 600_000;
const RECONCILIATION_EVIDENCE_PRUNE_BATCH = 100;

function syncClaimCandidateInTransaction(sql, taskId) {
  const candidate = sql.exec(`
    SELECT task.task_id, task.tenant_id, task.project_id,
           COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) AS executor_id,
           task.created_at
    FROM orchestrator_tasks AS task
    WHERE task.task_id = ?
      AND task.state IN ('SCHEDULED','RUNNING','VERIFYING')
      AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM orchestrator_execution_leases AS lease
        WHERE lease.task_id = task.task_id AND lease.worker_id IS NOT NULL
      )
  `, taskId).toArray()[0];

  if (!candidate) {
    sql.exec("DELETE FROM orchestrator_claim_candidates WHERE task_id = ?", taskId);
    return false;
  }
  sql.exec(
    "INSERT INTO orchestrator_claim_candidates (task_id, executor_id, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET executor_id = excluded.executor_id, created_at = excluded.created_at, tenant_id = excluded.tenant_id, project_id = excluded.project_id",
    candidate.task_id, candidate.executor_id, candidate.created_at, candidate.tenant_id, candidate.project_id,
  );
  return true;
}

function reconcileClaimCandidatesInBoundedBatch(sql, executorId, tenantId, projectId, now) {
  const cursorKey = canonicalJson([executorId, tenantId, projectId]);
  const cursor = sql.exec(
    "SELECT last_created_at, last_task_id, scan_complete FROM orchestrator_claim_scan_cursors WHERE executor_id = ? AND tenant_id = ? AND project_id = ?",
    cursorKey, tenantId, projectId,
  ).toArray()[0];
  if (cursor?.scan_complete === 1) return { scanned: 0, complete: true };

  const rows = cursor
    ? sql.exec(
      "SELECT task_id, created_at FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ? AND (created_at, task_id) > (?, ?) ORDER BY created_at, task_id LIMIT ?",
      tenantId, projectId, executorId, cursor.last_created_at, cursor.last_task_id,
      CLAIM_FALLBACK_BATCH_SIZE,
    ).toArray()
    : sql.exec(
      "SELECT task_id, created_at FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ? ORDER BY created_at, task_id LIMIT ?",
      tenantId, projectId, executorId, CLAIM_FALLBACK_BATCH_SIZE,
    ).toArray();

  for (const row of rows) syncClaimCandidateInTransaction(sql, row.task_id);

  const last = rows.at(-1) ?? cursor;
  if (last) {
    const scanComplete = rows.length < CLAIM_FALLBACK_BATCH_SIZE ? 1 : 0;
    sql.exec(
      "INSERT INTO orchestrator_claim_scan_cursors (executor_id, last_created_at, last_task_id, scan_complete, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(executor_id) DO UPDATE SET last_created_at = excluded.last_created_at, last_task_id = excluded.last_task_id, scan_complete = excluded.scan_complete, updated_at = excluded.updated_at, tenant_id = excluded.tenant_id, project_id = excluded.project_id",
      cursorKey, last.created_at ?? last.last_created_at, last.task_id ?? last.last_task_id,
      scanComplete, now, tenantId, projectId,
    );
  }
  return { scanned: rows.length, complete: rows.length < CLAIM_FALLBACK_BATCH_SIZE };
}

function pruneConsumedReconciliationEvidenceInTransaction(sql, tenantId, projectId, now) {
  const cutoff = now - RECONCILIATION_EVIDENCE_RETENTION_MS;
  if (cutoff < 1) return;
  sql.exec(
    "DELETE FROM orchestrator_consumed_reconciliation_evidence WHERE tenant_id = ? AND project_id = ? AND evidence_id IN (SELECT evidence_id FROM orchestrator_consumed_reconciliation_evidence WHERE tenant_id = ? AND project_id = ? AND expires_at < ? ORDER BY expires_at LIMIT ?)",
    tenantId, projectId, tenantId, projectId, cutoff, RECONCILIATION_EVIDENCE_PRUNE_BATCH,
  );
}

function outboxFromRow(row) {
  if (!row) return null;
  return {
    eventId: row.event_id,
    idempotencyKey: row.idempotency_key,
    taskId: row.task_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    eventType: row.event_type,
    payload: parseJson(row.payload_json, "outbox payload"),
    status: row.status,
    attempts: row.attempts,
    leaseWorkerId: row.lease_worker_id,
    leaseGeneration: row.lease_generation,
    leaseUntil: row.lease_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retryState: row.retry_state ?? "READY",
    nextAttemptAt: row.next_attempt_at ?? 0,
    lastErrorCode: row.last_error_code ?? null,
    deadLetteredAt: row.dead_lettered_at ?? null,
  };
}

function tenantProjectIdempotencyKey(tenantId, projectId, idempotencyKey) {
  // The reserved legacy scope is valid only for rows being migrated; public
  // APIs independently require a verified, non-legacy tenant/project scope.
  if (tenantId !== "__legacy__") identifier(tenantId, "tenantId");
  if (projectId !== "__legacy__") identifier(projectId, "projectId");
  identifier(idempotencyKey, "idempotencyKey");
  // Length-prefixing makes the tuple encoding injective even when identifiers
  // contain punctuation. The global UNIQUE constraint remains a safe physical
  // constraint while callers receive independent tenant/project key spaces.
  return "tp1:" + tenantId.length + ":" + tenantId +
    ":" + projectId.length + ":" + projectId +
    ":" + idempotencyKey.length + ":" + idempotencyKey;
}

function validateOutboxInput(input) {
  if (!input || typeof input !== "object") throw fail("outbox input must be an object.");
  const eventId = identifier(input.eventId, "eventId");
  const tenantId = identifier(input.tenantId, "tenantId");
  const projectId = identifier(input.projectId, "projectId");
  const idempotencyKey = tenantProjectIdempotencyKey(tenantId, projectId, input.idempotencyKey);
  const taskId = identifier(input.taskId, "taskId");
  const eventType = identifier(input.eventType, "eventType");
  const payloadJson = serializeBounded(input.payload, "outbox payload");
  const now = timestamp(input.now);
  return { eventId, idempotencyKey, tenantId, projectId, taskId, eventType, payloadJson, now };
}

function enqueueOutboxInTransaction(sql, input) {
  const taskScope = sql.exec(
    "SELECT tenant_id, project_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
    input.taskId, input.tenantId, input.projectId,
  ).toArray()[0];
  if (!taskScope) return { enqueued: false, reason: "TASK_NOT_FOUND" };
  const existing = sql.exec(
    "SELECT * FROM orchestrator_outbox_events WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ?",
    input.idempotencyKey, input.tenantId, input.projectId,
  ).toArray()[0];
  if (existing) {
    if (existing.task_id === input.taskId && existing.event_type === input.eventType &&
        existing.payload_json === input.payloadJson) {
      return { enqueued: false, replay: true, event: outboxFromRow(existing) };
    }
    return { enqueued: false, conflict: true, reason: "IDEMPOTENCY_CONFLICT" };
  }
  const eventIdRow = sql.exec(
    "SELECT event_id FROM orchestrator_outbox_events WHERE event_id = ?",
    input.eventId,
  ).toArray()[0];
  if (eventIdRow) return { enqueued: false, conflict: true, reason: "EVENT_ID_CONFLICT" };
  sql.exec(
    "INSERT INTO orchestrator_outbox_events (event_id, idempotency_key, task_id, event_type, payload_json, status, attempts, lease_worker_id, lease_generation, lease_until, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, NULL, 0, 0, ?, ?, ?, ?)",
    input.eventId, input.idempotencyKey, input.taskId, input.eventType, input.payloadJson,
    input.now, input.now, taskScope.tenant_id, taskScope.project_id,
  );
  const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", input.eventId).toArray()[0];
  return { enqueued: true, event: outboxFromRow(row) };
}

export class OrchestratorLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    sql.exec("PRAGMA foreign_keys = ON");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_tasks (
        task_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
        state TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version > 0),
        task_json TEXT NOT NULL CHECK(json_valid(task_json)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_state ON orchestrator_tasks(state, created_at)");
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_executor_state_created ON orchestrator_tasks(state, COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)");
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_executor_created ON orchestrator_tasks(COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_processed_messages (
        message_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
        envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json)),
        received_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('ACCEPTED','QUARANTINED'))
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_messages_by_task ON orchestrator_processed_messages(task_id, received_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_execution_leases (
        task_id TEXT PRIMARY KEY,
        worker_id TEXT,
        lease_generation INTEGER NOT NULL CHECK(lease_generation >= 0),
        lease_until INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_claim_candidates (
        task_id TEXT PRIMARY KEY REFERENCES orchestrator_tasks(task_id) ON DELETE CASCADE,
        executor_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_claim_candidates_by_executor_order ON orchestrator_claim_candidates(executor_id, created_at, task_id)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_claim_scan_cursors (
        executor_id TEXT PRIMARY KEY,
        last_created_at INTEGER NOT NULL,
        last_task_id TEXT NOT NULL,
        scan_complete INTEGER NOT NULL CHECK(scan_complete IN (0,1)),
        updated_at INTEGER NOT NULL
      )
    `);
    // Legacy task discovery is performed incrementally by the bounded claim fallback.
    // No full-table scan runs while a Durable Object starts.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_outbox_events (
        event_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
        status TEXT NOT NULL CHECK(status IN ('PENDING','IN_PROGRESS','COMPLETED')),
        attempts INTEGER NOT NULL CHECK(attempts >= 0),
        lease_worker_id TEXT,
        lease_generation INTEGER NOT NULL CHECK(lease_generation >= 0),
        lease_until INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_outbox_by_status ON orchestrator_outbox_events(status, created_at)");
    const outboxColumns = sql.exec("PRAGMA table_info(orchestrator_outbox_events)").toArray().map(column => column.name);
    if (!outboxColumns.includes("retry_state")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN retry_state TEXT NOT NULL DEFAULT 'READY' CHECK(retry_state IN ('READY','RETRY_WAIT','DEAD_LETTER'))");
    }
    if (!outboxColumns.includes("next_attempt_at")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK(next_attempt_at >= 0)");
    }
    if (!outboxColumns.includes("last_error_code")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN last_error_code TEXT");
    }
    if (!outboxColumns.includes("dead_lettered_at")) {
      sql.exec("ALTER TABLE orchestrator_outbox_events ADD COLUMN dead_lettered_at INTEGER");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_outbox_retry_schedule ON orchestrator_outbox_events(status, retry_state, next_attempt_at, created_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_outbox_receipts (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        schema_version INTEGER NOT NULL CHECK(schema_version = 1),
        envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256) = 64),
        consumer_id TEXT NOT NULL,
        received_at INTEGER NOT NULL
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_outbox_dead_letters (
        source_queue TEXT NOT NULL,
        message_id TEXT NOT NULL,
        message_attempts INTEGER NOT NULL CHECK(message_attempts BETWEEN 1 AND 100),
        message_timestamp INTEGER NOT NULL,
        body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 64),
        body_json TEXT NOT NULL CHECK(json_valid(body_json)),
        archived_at INTEGER NOT NULL,
        PRIMARY KEY (source_queue, message_id)
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_outbox_dead_letters_by_time ON orchestrator_outbox_dead_letters(archived_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_consumed_assertions (
        jti TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        role TEXT NOT NULL,
        operation TEXT NOT NULL,
        key_id TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_consumed_assertions_by_expiry ON orchestrator_consumed_assertions(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_consumed_reconciliation_evidence (
        evidence_id TEXT PRIMARY KEY,
        evidence_hash TEXT NOT NULL CHECK(length(evidence_hash) = 64),
        task_id TEXT NOT NULL,
        prior_generation INTEGER NOT NULL CHECK(prior_generation > 0),
        issuer TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_consumed_reconciliation_evidence_by_expiry ON orchestrator_consumed_reconciliation_evidence(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_github_webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 64),
        event_name TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_github_deliveries_by_expiry ON orchestrator_github_webhook_deliveries(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_github_business_idempotency (
        idempotency_key TEXT PRIMARY KEY,
        input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
        first_delivery_id TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_github_business_idempotency_by_expiry ON orchestrator_github_business_idempotency(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_owner_consumed_assertions (
        jti TEXT PRIMARY KEY,
        assertion_hash TEXT NOT NULL CHECK(length(assertion_hash) = 64),
        repository_id INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER NOT NULL
      )
    `);
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_owner_assertions_by_expiry ON orchestrator_owner_consumed_assertions(expires_at)");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_owner_command_receipts (
        delivery_id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL UNIQUE,
        body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 64),
        command_hash TEXT NOT NULL CHECK(length(command_hash) = 64),
        assertion_jti TEXT NOT NULL,
        task_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        repository TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        comment_created_at INTEGER NOT NULL,
        result_json TEXT NOT NULL CHECK(json_valid(result_json)),
        created_at INTEGER NOT NULL
      )
    `);
    const ownerReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_owner_command_receipts)").toArray().map(column => column.name),
    );
    if (!ownerReceiptColumns.has("task_id")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN task_id TEXT NOT NULL DEFAULT ''");
    if (!ownerReceiptColumns.has("operation")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN operation TEXT NOT NULL DEFAULT ''");
    if (!ownerReceiptColumns.has("repository")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN repository TEXT NOT NULL DEFAULT ''");
    if (!ownerReceiptColumns.has("issue_number")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN issue_number INTEGER NOT NULL DEFAULT 0");
    if (!ownerReceiptColumns.has("comment_created_at")) sql.exec("ALTER TABLE orchestrator_owner_command_receipts ADD COLUMN comment_created_at INTEGER NOT NULL DEFAULT 0");

    sql.exec(`
      CREATE TABLE IF NOT EXISTS orchestrator_audit_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        event_type TEXT NOT NULL,
        details_json TEXT NOT NULL CHECK(json_valid(details_json)),
        previous_hash TEXT,
        event_hash TEXT NOT NULL CHECK(length(event_hash) = 64),
        created_at INTEGER NOT NULL
      )
    `);
    const auditColumns = sql.exec("PRAGMA table_info(orchestrator_audit_events)").toArray().map(column => column.name);
    if (!auditColumns.includes("actor_role")) {
      sql.exec("ALTER TABLE orchestrator_audit_events ADD COLUMN actor_role TEXT NOT NULL DEFAULT 'unknown'");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_audit_by_task ON orchestrator_audit_events(task_id, sequence)");

    // Schema v8: additive tenant/project attribution. Existing rows are retained
    // and explicitly isolated under the legacy scope until an authenticated
    // migration maps them to a verified tenant and project.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at INTEGER NOT NULL,
          description TEXT NOT NULL
        )
      `);
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 8",
      ).toArray()[0];
      if (applied) return;

      const scopedTables = [
        "orchestrator_tasks",
        "orchestrator_processed_messages",
        "orchestrator_execution_leases",
        "orchestrator_claim_candidates",
        "orchestrator_claim_scan_cursors",
        "orchestrator_outbox_events",
        "orchestrator_outbox_receipts",
        "orchestrator_outbox_dead_letters",
        "orchestrator_consumed_assertions",
        "orchestrator_consumed_reconciliation_evidence",
        "orchestrator_github_webhook_deliveries",
        "orchestrator_github_business_idempotency",
        "orchestrator_owner_consumed_assertions",
        "orchestrator_owner_command_receipts",
        "orchestrator_audit_events",
      ];
      for (const table of scopedTables) {
        const columns = new Set(sql.exec(`PRAGMA table_info(${table})`).toArray().map(column => column.name));
        if (!columns.has("tenant_id")) {
          sql.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '__legacy__'`);
        }
        if (!columns.has("project_id")) {
          sql.exec(`ALTER TABLE ${table} ADD COLUMN project_id TEXT NOT NULL DEFAULT '__legacy__'`);
        }
      }

      // Recover explicit scope only from already-persisted task projections.
      // Missing/invalid legacy attributes never inherit a caller-supplied scope.
      sql.exec(`
        UPDATE orchestrator_tasks
        SET tenant_id = COALESCE(NULLIF(CAST(json_extract(task_json, '$.tenantId') AS TEXT), ''), '__legacy__'),
            project_id = COALESCE(NULLIF(CAST(json_extract(task_json, '$.projectId') AS TEXT), ''), '__legacy__')
      `);
      const taskScopedTables = [
        "orchestrator_processed_messages",
        "orchestrator_execution_leases",
        "orchestrator_claim_candidates",
        "orchestrator_outbox_events",
        "orchestrator_consumed_reconciliation_evidence",
        "orchestrator_owner_consumed_assertions",
        "orchestrator_owner_command_receipts",
        "orchestrator_audit_events",
      ];
      for (const table of taskScopedTables) {
        sql.exec(`
          UPDATE ${table}
          SET tenant_id = COALESCE((
                SELECT task.tenant_id FROM orchestrator_tasks AS task
                WHERE task.task_id = ${table}.task_id
              ), '__legacy__'),
              project_id = COALESCE((
                SELECT task.project_id FROM orchestrator_tasks AS task
                WHERE task.task_id = ${table}.task_id
              ), '__legacy__')
          WHERE task_id IS NOT NULL
        `);
      }
      sql.exec(`
        UPDATE orchestrator_outbox_receipts
        SET tenant_id = COALESCE((
              SELECT event.tenant_id FROM orchestrator_outbox_events AS event
              WHERE event.event_id = orchestrator_outbox_receipts.event_id
            ), '__legacy__'),
            project_id = COALESCE((
              SELECT event.project_id FROM orchestrator_outbox_events AS event
              WHERE event.event_id = orchestrator_outbox_receipts.event_id
            ), '__legacy__')
      `);

      for (const table of scopedTables) {
        sql.exec(`CREATE INDEX IF NOT EXISTS ${table}_by_tenant_project ON ${table}(tenant_id, project_id)`);
      }
      sql.exec(
        "INSERT OR IGNORE INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (8, ?, ?)",
        Date.now(),
        "Add tenant/project attribution to all ledger persistence tables; preserve unmapped records in legacy scope",
      );
    });

    // Schema v9: encode caller idempotency keys as an injective tenant/project
    // tuple. This preserves old global UNIQUE constraints and all primary keys,
    // while allowing independent tenants to reuse the same caller-supplied key.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 9",
      ).toArray()[0];
      if (applied) return;

      const tasks = sql.exec(
        "SELECT task_id, idempotency_key, tenant_id, project_id FROM orchestrator_tasks",
      ).toArray();
      for (const row of tasks) {
        sql.exec(
          "UPDATE orchestrator_tasks SET idempotency_key = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          tenantProjectIdempotencyKey(row.tenant_id, row.project_id, row.idempotency_key),
          row.task_id, row.tenant_id, row.project_id,
        );
      }

      const events = sql.exec(
        "SELECT event_id, idempotency_key, tenant_id, project_id FROM orchestrator_outbox_events",
      ).toArray();
      for (const row of events) {
        sql.exec(
          "UPDATE orchestrator_outbox_events SET idempotency_key = ? WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
          tenantProjectIdempotencyKey(row.tenant_id, row.project_id, row.idempotency_key),
          row.event_id, row.tenant_id, row.project_id,
        );
      }

      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_tasks_by_tenant_project_idempotency ON orchestrator_tasks(tenant_id, project_id, idempotency_key)",
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_outbox_by_tenant_project_idempotency ON orchestrator_outbox_events(tenant_id, project_id, idempotency_key)",
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_claim_candidates_by_scope_executor_order ON orchestrator_claim_candidates(executor_id, tenant_id, project_id, created_at, task_id)",
      );
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (9, ?, ?)",
        Date.now(),
        "Namespace task and outbox idempotency keys by injective tenant/project tuple; preserve existing identifiers and rows",
      );
    }); 

    // Schema v10: scope the bounded legacy-task discovery scan before executor
    // ordering. The v9 executor-only index can walk other tenants' rows before
    // satisfying the LIMIT when worker identifiers are shared across scopes.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 10",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_scope_executor_created ON orchestrator_tasks(tenant_id, project_id, COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)",
      );
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (10, ?, ?)",
        Date.now(),
        "Index bounded candidate backfill by tenant, project, executor and stable task order",
      );
    });

    // Schema v11: make claim failure diagnostics scope/state selective.
    // The v10 scope/executor index leaves state as a residual predicate for
    // existence probes; this index covers tenant, project, state and executor.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 11",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_tasks_by_scope_state_executor_created ON orchestrator_tasks(tenant_id, project_id, state, COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')), created_at, task_id)",
      );
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (11, ?, ?)",
        Date.now(),
        "Scope claim diagnostic existence probes by tenant, project, state and executor",
      );
    });

    // Schema v12: remove the superseded task-only tenant/project index.
    // The v10/v11 indexes retain this prefix; other tables keep their v8 indexes.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 12",
      ).toArray()[0];
      if (applied) return;
      sql.exec("DROP INDEX IF EXISTS orchestrator_tasks_by_tenant_project");
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (12, ?, ?)",
        Date.now(),
        "Drop superseded tenant/project index from orchestrator_tasks; retain scoped indexes on other ledger tables",
      );
    });

    // Schema v13: persist monotonic high-water timestamps per worker issuer and Owner.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_ledger_clock (
          clock_domain TEXT PRIMARY KEY CHECK(
            clock_domain IN ('owner','ledger') OR
            (substr(clock_domain, 1, 7) = 'worker:' AND length(clock_domain) BETWEEN 8 AND 167)
          ),
          last_seen_ms INTEGER NOT NULL CHECK(last_seen_ms > 0)
        )
      `);
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 13",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (13, ?, ?)",
        Date.now(),
        "Persist per-issuer monotonic assertion clock high-water timestamps",
      );
    });

    // Schema v14: bind each durable Outbox Receipt to the Lease generation
    // that authorized delivery. Existing receipts default to generation 0 and
    // remain explicitly untrusted; they are never promoted during migration.
    this.ctx.storage.transactionSync(() => {
      const receiptColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_outbox_receipts)").toArray().map(column => column.name),
      );
      if (!receiptColumns.has("lease_generation")) {
        sql.exec(
          "ALTER TABLE orchestrator_outbox_receipts ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0)",
        );
      }
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 14",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (14, ?, ?)",
        Date.now(),
        "Bind Outbox receipts to the authorizing Lease generation; keep legacy receipts unverified at generation zero",
      );
    });

    // Schema v15: one-time Task Admission consumption and immutable decision evidence.
    // The receipt is linked to both the Task and its hash-chained audit event.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 15",
      ).toArray()[0];
      const table = sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_task_admission_receipts'",
      ).toArray()[0];
      const triggerNames = [
        "orchestrator_task_admission_receipts_no_update",
        "orchestrator_task_admission_receipts_no_delete",
      ];
      const triggers = sql.exec(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?)",
        ...triggerNames,
      ).toArray();

      if (applied) {
        const columns = new Set(sql.exec(
          "PRAGMA table_info(orchestrator_task_admission_receipts)",
        ).toArray().map(column => column.name));
        const requiredColumns = [
          "receipt_id", "issuer", "key_id", "admission_jti", "grant_sha256", "admission_id",
          "principal_id", "tenant_id", "project_id", "task_id", "task_digest",
          "idempotency_key_digest", "input_hash", "membership_id", "membership_version",
          "policy_scope_epoch", "policy_rule_version", "policy_rule_resource_digest",
          "policy_decision_id", "rechecked_at", "recheck_decision_id", "issued_at",
          "expires_at", "consumed_at", "evidence_json", "evidence_sha256", "replay_fingerprint_sha256", "audit_event_id",
        ];
        if (!table || requiredColumns.some(column => !columns.has(column)) ||
            triggers.length !== 2 || triggers.some(trigger =>
              !triggerNames.includes(trigger.name) || trigger.tbl_name !== "orchestrator_task_admission_receipts" ||
              !trigger.sql?.includes("BEFORE") || !trigger.sql?.includes("RAISE(ABORT") || !trigger.sql?.includes("immutable")) ||
            !sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'orchestrator_task_admission_receipts_by_scope'").toArray()[0]) {
          throw fail("Task Admission receipt schema v15 is incomplete or was altered.", "SCHEMA_MIGRATION_INVALID");
        }
        return;
      }

      if (table || triggers.length > 0) {
        throw fail("Task Admission receipt schema objects exist without migration v15.", "SCHEMA_MIGRATION_CONFLICT");
      }
      sql.exec(`
        CREATE TABLE orchestrator_task_admission_receipts (
          receipt_id TEXT PRIMARY KEY,
          issuer TEXT NOT NULL,
          key_id TEXT NOT NULL,
          admission_jti TEXT NOT NULL,
          grant_sha256 TEXT NOT NULL CHECK(length(grant_sha256) = 64),
          admission_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          task_digest TEXT NOT NULL CHECK(length(task_digest) = 64),
          idempotency_key_digest TEXT NOT NULL CHECK(length(idempotency_key_digest) = 64),
          input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL CHECK(membership_version > 0),
          policy_scope_epoch INTEGER NOT NULL CHECK(policy_scope_epoch >= 0),
          policy_rule_version INTEGER NOT NULL CHECK(policy_rule_version > 0),
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          rechecked_at INTEGER NOT NULL CHECK(rechecked_at > 0),
          recheck_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL CHECK(issued_at > 0),
          expires_at INTEGER NOT NULL CHECK(expires_at > issued_at),
          consumed_at INTEGER NOT NULL CHECK(consumed_at > 0),
          evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
          evidence_sha256 TEXT NOT NULL CHECK(length(evidence_sha256) = 64),
          replay_fingerprint_sha256 TEXT NOT NULL CHECK(length(replay_fingerprint_sha256) = 64),
          audit_event_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_audit_events(event_id) ON DELETE RESTRICT,
          UNIQUE(issuer, admission_jti)
        )
      `);
      sql.exec(
        "CREATE INDEX orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)",
      );
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'Task Admission receipts are immutable'); END
      `);
      sql.exec(`
        CREATE TRIGGER orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'Task Admission receipts are immutable'); END
      `);
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (15, ?, ?)",
        Date.now(),
        "Persist issuer-scoped one-time Task Admission receipts linked atomically to Task and audit evidence",
      );
    });

  }

  ping() {
    const sql = this.ctx.storage.sql;
    const result = sql.exec("SELECT 1 AS ok").one();
    const tableNames = new Set(
      sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map(row => row.name),
    );
    const requiredTablesOk = [
      "orchestrator_tasks",
      "orchestrator_outbox_events",
      "orchestrator_outbox_receipts",
      "orchestrator_audit_events",
      "orchestrator_owner_command_receipts",
      "orchestrator_ledger_clock",
      "orchestrator_task_admission_receipts",
    ].every(name => tableNames.has(name));
    return {
      ok: Number(result.ok) === 1 && requiredTablesOk,
      schemaVersion: 15,
      storage: {
        requiredTables: requiredTablesOk,
      },
    };
  }

  checkIntegrity() {
    const integrityRows = this.ctx.storage.sql.exec("PRAGMA quick_check(1)").toArray();
    const integrityValue = integrityRows.length === 1
      ? Object.values(integrityRows[0])[0]
      : null;
    const integrityOk = integrityValue === "ok";
    return {
      ok: integrityOk,
      integrityCheck: integrityOk ? "ok" : "failed",
      errorCount: integrityOk ? 0 : integrityRows.length,
    };
  }

  async claimGitHubDelivery({
    deliveryId, bodySha256, eventName, receivedAt, idempotencyKey, inputHash,
    workerAssertion, now = Date.now(),
  } = {}) {
    const validDeliveryId = typeof deliveryId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(deliveryId);
    const validDigest = typeof bodySha256 === "string" && SHA256.test(bodySha256);
    const validEvent = typeof eventName === "string" && /^[a-z_]{2,32}$/.test(eventName);
    const hasBusinessKey = idempotencyKey !== undefined || inputHash !== undefined;
    const validBusinessKey = !hasBusinessKey ||
      (typeof idempotencyKey === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(idempotencyKey) &&
       typeof inputHash === "string" && SHA256.test(inputHash));
    if (!validDeliveryId || !validDigest || !validEvent || !validBusinessKey ||
        !Number.isSafeInteger(receivedAt) || receivedAt < 1) {
      return { claimed: false, replay: false, reason: "INVALID_DELIVERY" };
    }
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "claimGitHubDelivery", {
      tenantId: "platform",
      projectId: "github-webhook-ingress",
      taskId: null,
      actorId: "github-webhook-ingress",
      now,
    });
    if (!verifiedAssertion) {
      return { claimed: false, replay: false, reason: "ORCHESTRATOR_REQUIRED" };
    }

    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { claimed: false, replay: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const expiresAt = consumedNowMs + 30 * 24 * 60 * 60 * 1000;
      sql.exec(
        "DELETE FROM orchestrator_github_webhook_deliveries WHERE delivery_id IN (SELECT delivery_id FROM orchestrator_github_webhook_deliveries WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)",
        consumedNowMs,
      );
      sql.exec(
        "DELETE FROM orchestrator_github_business_idempotency WHERE idempotency_key IN (SELECT idempotency_key FROM orchestrator_github_business_idempotency WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)",
        consumedNowMs,
      );
      const existingDelivery = sql.exec(
        "SELECT * FROM orchestrator_github_webhook_deliveries WHERE delivery_id = ?",
        deliveryId,
      ).toArray()[0];
      if (existingDelivery) {
        if (existingDelivery.body_sha256 === bodySha256 && existingDelivery.event_name === eventName) {
          return { claimed: false, replay: true, deliveryId, bodySha256, reason: "DELIVERY_REPLAY" };
        }
        return { claimed: false, replay: false, conflict: true, reason: "DELIVERY_ID_CONFLICT" };
      }

      if (hasBusinessKey) {
        const existingBusiness = sql.exec(
          "SELECT * FROM orchestrator_github_business_idempotency WHERE idempotency_key = ?",
          idempotencyKey,
        ).toArray()[0];
        if (existingBusiness) {
          sql.exec(
            "INSERT INTO orchestrator_github_webhook_deliveries (delivery_id, body_sha256, event_name, received_at, expires_at) VALUES (?, ?, ?, ?, ?)",
            deliveryId, bodySha256, eventName, receivedAt, expiresAt,
          );
          if (existingBusiness.input_hash === inputHash) {
            return { claimed: false, replay: true, deliveryId, bodySha256, reason: "BUSINESS_REPLAY" };
          }
          return { claimed: false, replay: false, conflict: true, deliveryId, reason: "BUSINESS_IDEMPOTENCY_CONFLICT" };
        }
      }

      sql.exec(
        "INSERT INTO orchestrator_github_webhook_deliveries (delivery_id, body_sha256, event_name, received_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        deliveryId, bodySha256, eventName, receivedAt, expiresAt,
      );
      if (hasBusinessKey) {
        sql.exec(
          "INSERT INTO orchestrator_github_business_idempotency (idempotency_key, input_hash, first_delivery_id, first_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)",
          idempotencyKey, inputHash, deliveryId, receivedAt, expiresAt,
        );
      }
      return { claimed: true, replay: false, deliveryId, bodySha256 };
    });
  }

  async createTask({ task, idempotencyKey, inputHash, now, workerId, workerAssertion, admissionGrant }) {
    if (!task || !hasTenantProjectScope(task.tenantId, task.projectId)) {
      return { created: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(idempotencyKey, "idempotencyKey");
    hash(inputHash, "inputHash");
    timestamp(now);
    if (workerId !== "orchestrator-scheduler") {
      return { created: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    try {
      identifier(task.taskId, "taskId");
    } catch {
      return { created: false, reason: "INVALID_TASK" };
    }
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "createTask", {
      tenantId: task.tenantId,
      projectId: task.projectId,
      taskId: task.taskId,
      actorId: workerId,
      now,
    });
    if (!verifiedAssertion?.admissionEvidence) {
      return { created: false, reason: "ORCHESTRATOR_REQUIRED" };
    }

    let normalizedTask;
    let taskJson;
    try {
      if (!task || typeof task !== "object" || Array.isArray(task)) throw fail("task must be an object.");
      identifier(task.taskId, "taskId");
      if (!TASK_STATES.includes(task.state) || !Number.isSafeInteger(task.version) || task.version < 1 ||
          !Number.isSafeInteger(task.createdAt) || !Number.isSafeInteger(task.updatedAt) ||
          task.createdAt < 1 || task.updatedAt < task.createdAt) {
        throw fail("task projection is invalid.");
      }
      normalizedTask = { ...task, agentRound: task.agentRound ?? 0 };
      if (!Number.isSafeInteger(normalizedTask.agentRound) || normalizedTask.agentRound < 0 || normalizedTask.agentRound > 4) {
        throw fail("agentRound must be an integer from zero through four.", "INVALID_AGENT_ROUND");
      }
      taskJson = serializeBounded(normalizedTask, "task");
    } catch (error) {
      return { created: false, reason: typeof error?.code === "string" ? error.code : "INVALID_TASK" };
    }

    const evidence = verifiedAssertion.admissionEvidence;
    const scopedIdempotencyKey = tenantProjectIdempotencyKey(
      normalizedTask.tenantId, normalizedTask.projectId, idempotencyKey,
    );
    let taskDigest;
    let idempotencyKeyDigest;
    let evidenceJson;
    let evidenceSha256;
    let replayFingerprintSha256;
    let receiptId;
    let auditEventId;
    let auditDetailsJson;
    try {
      [taskDigest, idempotencyKeyDigest] = await Promise.all([
        taskAdmissionDigest(normalizedTask),
        admissionTextDigest(idempotencyKey),
      ]);
      if (evidence.issuer !== "tenant-directory" ||
          evidence.tenantId !== normalizedTask.tenantId ||
          evidence.projectId !== normalizedTask.projectId ||
          evidence.taskId !== normalizedTask.taskId ||
          evidence.taskDigest !== taskDigest ||
          evidence.idempotencyKeyDigest !== idempotencyKeyDigest ||
          evidence.inputHash !== inputHash ||
          evidence.recheckDecisionId !== evidence.policyDecisionId) {
        return { created: false, reason: "ADMISSION_EVIDENCE_MISMATCH" };
      }
      let decodedGrant;
      let verifiedGrant;
      let grantSha256;
      try {
        if (typeof admissionGrant !== "string") throw fail("Task Admission Grant is required.", "ADMISSION_GRANT_INVALID");
        decodedGrant = decodeTaskAdmissionGrantClaims(admissionGrant);
        if (decodedGrant.keyId !== evidence.keyId) {
          throw fail("Task Admission Grant key identifier does not match signed evidence.", "ADMISSION_GRANT_INVALID");
        }
        verifiedGrant = await verifyTaskAdmissionGrant(
          this.env?.ORCHESTRATOR_LEDGER_ADMISSION_VERIFY_PUBLIC_KEYS,
          admissionGrant,
          {
            principalId: evidence.principalId,
            tenantId: normalizedTask.tenantId,
            projectId: normalizedTask.projectId,
            taskId: normalizedTask.taskId,
            taskDigest,
            idempotencyKeyDigest,
            inputHash,
            membershipId: evidence.membershipId,
            membershipVersion: evidence.membershipVersion,
            policyScopeEpoch: evidence.policyScopeEpoch,
            policyRuleVersion: evidence.policyRuleVersion,
            policyRuleResourceDigest: evidence.policyRuleResourceDigest,
            policyDecisionId: evidence.policyDecisionId,
            admissionId: evidence.admissionId,
            jti: evidence.jti,
            issuedAt: evidence.issuedAt,
            expiresAt: evidence.expiresAt,
            nowMs: now,
            allowExpiredForLedgerClockCheck: true,
          },
        );
        grantSha256 = await taskAdmissionGrantDigest(admissionGrant);
        if (grantSha256 !== evidence.grantSha256 ||
            verifiedGrant.iss !== evidence.issuer ||
            verifiedGrant.sub !== evidence.principalId ||
            verifiedGrant.tenantId !== evidence.tenantId ||
            verifiedGrant.projectId !== evidence.projectId ||
            verifiedGrant.taskId !== evidence.taskId) {
          throw fail("Task Admission Grant does not match signed evidence.", "ADMISSION_GRANT_INVALID");
        }
      } catch {
        return { created: false, reason: "ADMISSION_GRANT_INVALID" };
      }
      evidenceJson = canonicalJson(evidence);
      const evidenceReplayProjection = { ...evidence };
      delete evidenceReplayProjection.recheckedAt;
      evidenceSha256 = await sha256Canonical(evidence);
      replayFingerprintSha256 = await sha256Canonical(evidenceReplayProjection);
      receiptId = "admission-receipt-" + evidence.grantSha256;
      auditEventId = "task-admission-" + evidence.grantSha256;
      auditDetailsJson = serializeBounded({
        receiptId,
        issuer: evidence.issuer,
        keyId: evidence.keyId,
        admissionJti: evidence.jti,
        grantSha256: evidence.grantSha256,
        admissionId: evidence.admissionId,
        principalId: evidence.principalId,
        tenantId: evidence.tenantId,
        projectId: evidence.projectId,
        taskId: evidence.taskId,
        taskDigest,
        idempotencyKeyDigest,
        inputHash,
        membershipId: evidence.membershipId,
        membershipVersion: evidence.membershipVersion,
        policyScopeEpoch: evidence.policyScopeEpoch,
        policyRuleVersion: evidence.policyRuleVersion,
        policyRuleResourceDigest: evidence.policyRuleResourceDigest,
        policyDecisionId: evidence.policyDecisionId,
        recheckedAt: evidence.recheckedAt,
        recheckDecisionId: evidence.recheckDecisionId,
        evidenceSha256,
        replayFingerprintSha256,
      }, "Task Admission audit details");
    } catch (error) {
      return { created: false, reason: typeof error?.code === "string" ? error.code : "INVALID_ADMISSION_EVIDENCE" };
    }

    const sql = this.ctx.storage.sql;
    const clockDomain = "worker:" + verifiedAssertion.subject;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const clockRow = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        clockDomain,
      ).toArray()[0];
      const lastSeenMs = clockRow?.last_seen_ms ?? now;
      if (now < lastSeenMs - LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const effectiveNowMs = Math.max(now, lastSeenMs);
      const effectiveNowSeconds = Math.floor(effectiveNowMs / 1000);
      if (evidence.recheckedAt < evidence.issuedAt * 1000 - ADMISSION_CLOCK_SKEW_SECONDS * 1000 ||
          evidence.recheckedAt > effectiveNowMs + ADMISSION_CLOCK_SKEW_SECONDS * 1000 ||
          evidence.issuedAt > effectiveNowSeconds + ADMISSION_CLOCK_SKEW_SECONDS) {
        return { created: false, reason: "ADMISSION_EVIDENCE_MISMATCH" };
      }

      const previousAudit = sql.exec(
        "SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1",
        normalizedTask.tenantId,
        normalizedTask.projectId,
      ).toArray()[0];
      const previousHash = previousAudit?.event_hash ?? null;
      const auditDetails = JSON.parse(auditDetailsJson);
      const eventHash = await sha256Canonical({
        eventId: auditEventId,
        taskId: normalizedTask.taskId,
        actorId: evidence.principalId,
        actorRole: "principal",
        eventType: "TASK_ADMISSION_ACCEPTED",
        details: auditDetails,
        occurredAt: effectiveNowMs,
        previousHash,
      });

      const transactionResult = this.ctx.storage.transactionSync(() => {
        const advancedNowMs = advanceLedgerClock(sql, now, clockDomain);
        if (advancedNowMs === null) {
          return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
        }
        if (advancedNowMs !== effectiveNowMs) return { retry: true };

        const existingReceipt = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE issuer = ? AND admission_jti = ?",
          evidence.issuer,
          evidence.jti,
        ).toArray()[0];
        if (existingReceipt) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, advancedNowMs);
          if (consumedNowMs === null) {
            return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
          }
          const existingTask = sql.exec(
            "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            existingReceipt.task_id,
            evidence.tenantId,
            evidence.projectId,
          ).toArray()[0];
          const existingAudit = sql.exec(
            "SELECT * FROM orchestrator_audit_events WHERE event_id = ?",
            existingReceipt.audit_event_id,
          ).toArray()[0];
          let storedEvidenceProjection = null;
          try {
            const storedEvidence = parseJson(existingReceipt.evidence_json, "Task Admission receipt evidence");
            const stableStoredEvidence = { ...storedEvidence };
            delete stableStoredEvidence.recheckedAt;
            storedEvidenceProjection = canonicalJson(stableStoredEvidence);
          } catch {
            storedEvidenceProjection = null;
          }
          const stableCurrentEvidence = { ...evidence };
          delete stableCurrentEvidence.recheckedAt;
          const exactEvidence = storedEvidenceProjection === canonicalJson(stableCurrentEvidence);
          const exactReceipt = existingReceipt.receipt_id === receiptId &&
            existingReceipt.grant_sha256 === evidence.grantSha256 &&
            existingReceipt.admission_id === evidence.admissionId &&
            existingReceipt.principal_id === evidence.principalId &&
            existingReceipt.tenant_id === evidence.tenantId &&
            existingReceipt.project_id === evidence.projectId &&
            existingReceipt.task_id === evidence.taskId &&
            existingReceipt.task_digest === taskDigest &&
            existingReceipt.idempotency_key_digest === idempotencyKeyDigest &&
            existingReceipt.input_hash === inputHash &&
            exactEvidence &&
            existingReceipt.replay_fingerprint_sha256 === replayFingerprintSha256;
          const exactTask = existingTask &&
            existingTask.input_hash === inputHash &&
            existingTask.idempotency_key === scopedIdempotencyKey;
          const existingAuditDetails = existingAudit
            ? parseJson(existingAudit.details_json, "Task Admission audit details")
            : null;
          const exactAudit = existingAudit &&
            existingAudit.task_id === evidence.taskId &&
            existingAudit.actor_id === evidence.principalId &&
            existingAudit.actor_role === "principal" &&
            existingAudit.event_type === "TASK_ADMISSION_ACCEPTED" &&
            existingAudit.tenant_id === evidence.tenantId &&
            existingAudit.project_id === evidence.projectId &&
            existingAuditDetails.evidenceSha256 === existingReceipt.evidence_sha256 &&
            existingAuditDetails.replayFingerprintSha256 === replayFingerprintSha256;
          if (!exactReceipt) {
            return { result: { created: false, conflict: true, reason: "ADMISSION_JTI_REPLAY_CONFLICT" } };
          }
          if (!exactTask || !exactAudit) {
            return { result: { created: false, conflict: true, reason: "ADMISSION_RECEIPT_INTEGRITY_FAILURE" } };
          }
          return { result: { created: false, replay: true, task: taskFromRow(existingTask) } };
        }

        if (evidence.expiresAt <= effectiveNowSeconds) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, advancedNowMs);
          if (consumedNowMs === null) {
            return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
          }
          return { result: { created: false, reason: "ADMISSION_GRANT_EXPIRED" } };
        }

        const taskIdExisting = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ?",
          normalizedTask.taskId,
        ).toArray()[0];
        if (taskIdExisting) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, advancedNowMs);
          if (consumedNowMs === null) {
            return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
          }
          if (taskIdExisting.tenant_id !== normalizedTask.tenantId ||
              taskIdExisting.project_id !== normalizedTask.projectId) {
            return { result: { created: false, conflict: true, reason: "TASK_ID_CONFLICT" } };
          }
          const taskReceipt = sql.exec(
            "SELECT receipt_id FROM orchestrator_task_admission_receipts WHERE task_id = ?",
            normalizedTask.taskId,
          ).toArray()[0];
          if (taskReceipt) {
            return { result: { created: false, conflict: true, reason: "ADMISSION_REAUTHORIZATION_REQUIRED" } };
          }
          if (taskIdExisting.idempotency_key === scopedIdempotencyKey &&
              taskIdExisting.input_hash === inputHash) {
            return { result: { created: false, conflict: true, reason: "LEGACY_TASK_ADMISSION_UNVERIFIED" } };
          }
          return { result: { created: false, conflict: true, reason: "TASK_ID_CONFLICT" } };
        }

        const existingByIdempotency = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ?",
          scopedIdempotencyKey,
          normalizedTask.tenantId,
          normalizedTask.projectId,
        ).toArray()[0];
        if (existingByIdempotency) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, advancedNowMs);
          if (consumedNowMs === null) {
            return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
          }
          return {
            result: {
              created: false,
              conflict: true,
              reason: existingByIdempotency.task_id === normalizedTask.taskId &&
                existingByIdempotency.input_hash === inputHash
                ? "LEGACY_TASK_ADMISSION_UNVERIFIED"
                : "IDEMPOTENCY_CONFLICT",
            },
          };
        }

        const taskReceipt = sql.exec(
          "SELECT receipt_id FROM orchestrator_task_admission_receipts WHERE task_id = ?",
          normalizedTask.taskId,
        ).toArray()[0];
        if (taskReceipt) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, advancedNowMs);
          if (consumedNowMs === null) {
            return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
          }
          return { result: { created: false, conflict: true, reason: "ADMISSION_REAUTHORIZATION_REQUIRED" } };
        }

        const latestAudit = sql.exec(
          "SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1",
          normalizedTask.tenantId,
          normalizedTask.projectId,
        ).toArray()[0];
        if ((latestAudit?.event_hash ?? null) !== previousHash) return { retry: true };
        const duplicateAuditEvent = sql.exec(
          "SELECT event_id FROM orchestrator_audit_events WHERE event_id = ?",
          auditEventId,
        ).toArray()[0];
        if (duplicateAuditEvent) {
          return { result: { created: false, conflict: true, reason: "ADMISSION_RECEIPT_INTEGRITY_FAILURE" } };
        }

        const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, advancedNowMs);
        if (consumedNowMs === null) {
          return { result: { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" } };
        }
        sql.exec(
          "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          normalizedTask.taskId,
          scopedIdempotencyKey,
          inputHash,
          normalizedTask.state,
          normalizedTask.version,
          taskJson,
          normalizedTask.createdAt,
          normalizedTask.updatedAt,
          normalizedTask.tenantId,
          normalizedTask.projectId,
        );
        syncClaimCandidateInTransaction(sql, normalizedTask.taskId);
        sql.exec(
          "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, 'principal', 'TASK_ADMISSION_ACCEPTED', ?, ?, ?, ?, ?, ?)",
          auditEventId,
          normalizedTask.taskId,
          evidence.principalId,
          auditDetailsJson,
          previousHash,
          eventHash,
          consumedNowMs,
          normalizedTask.tenantId,
          normalizedTask.projectId,
        );
        sql.exec(
          "INSERT INTO orchestrator_task_admission_receipts (receipt_id, issuer, key_id, admission_jti, grant_sha256, admission_id, principal_id, tenant_id, project_id, task_id, task_digest, idempotency_key_digest, input_hash, membership_id, membership_version, policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, rechecked_at, recheck_decision_id, issued_at, expires_at, consumed_at, evidence_json, evidence_sha256, replay_fingerprint_sha256, audit_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          receiptId,
          evidence.issuer,
          evidence.keyId,
          evidence.jti,
          evidence.grantSha256,
          evidence.admissionId,
          evidence.principalId,
          evidence.tenantId,
          evidence.projectId,
          evidence.taskId,
          taskDigest,
          idempotencyKeyDigest,
          inputHash,
          evidence.membershipId,
          evidence.membershipVersion,
          evidence.policyScopeEpoch,
          evidence.policyRuleVersion,
          evidence.policyRuleResourceDigest,
          evidence.policyDecisionId,
          evidence.recheckedAt,
          evidence.recheckDecisionId,
          evidence.issuedAt,
          evidence.expiresAt,
          Math.floor(consumedNowMs / 1000),
          evidenceJson,
          evidenceSha256,
          replayFingerprintSha256,
          auditEventId,
        );
        return { result: { created: true, task: normalizedTask } };
      });
      if (transactionResult.retry) continue;
      return transactionResult.result;
    }
    return { created: false, reason: "AUDIT_CHAIN_CONTENTION" };
  }

  getTask({ taskId, tenantId, projectId } = {}) {
    try {
      identifier(taskId, "taskId");
      identifier(tenantId, "tenantId");
      identifier(projectId, "projectId");
    } catch {
      return null;
    }
    const row = this.ctx.storage.sql.exec(
      "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    return taskFromRow(row);
  }

  // Private Runtime helper: resolve only the Task's tenant/project scope so
  // Owner-command capabilities cannot be minted against caller-selected scope.
  getTaskScope({ taskId } = {}) {
    try {
      identifier(taskId, "taskId");
    } catch {
      return null;
    }
    const row = this.ctx.storage.sql.exec(
      "SELECT tenant_id, project_id FROM orchestrator_tasks WHERE task_id = ?",
      taskId,
    ).toArray()[0];
    return row ? { tenantId: row.tenant_id, projectId: row.project_id } : null;
  }

  async transitionTask(input) {
    if (!input || typeof input !== "object") throw fail("transition input must be an object.");
    let {
      taskId, tenantId, projectId, expectedVersion, expectedState, nextState, actor, evidence, now,
      workerId, workerAssertion, leaseGeneration, outboxEvent,
    } = input;
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { updated: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "transitionTask", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion) return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    let normalizedOutboxInput = null;
    let outboxRejectionReason = null;
    if (outboxEvent !== undefined) {
      try {
        normalizedOutboxInput = validateOutboxInput({ ...outboxEvent, taskId, tenantId, projectId, now });
      } catch (error) {
        outboxRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_EVENT";
      }
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      if (normalizedOutboxInput) normalizedOutboxInput.now = now;
      const row = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!row) return { updated: false, reason: "NOT_FOUND" };
      if (row.version !== expectedVersion || row.state !== expectedState) {
        return { updated: false, reason: "VERSION_OR_STATE_CONFLICT", task: taskFromRow(row) };
      }
      // Every transition is lease-fenced. Never let a caller bypass fencing by
      // changing the self-declared actor role from "agent" to "owner"/"system".
      if (actor?.role !== "agent" || typeof workerId !== "string" ||
          workerId !== actor?.id || workerId !== verifiedAssertion.actorId ||
          !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
        return { updated: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!lease || lease.worker_id !== workerId || lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { updated: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const current = taskFromRow(row);
      const assignedAgentId = current.executorId ?? current.assignedAgentId;
      if (assignedAgentId !== workerId) {
        return { updated: false, reason: "ASSIGNEE_MISMATCH", task: current };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (outboxRejectionReason) {
        return { updated: false, reason: outboxRejectionReason };
      }
      let next;
      let nextTaskJson;
      try {
        next = transitionTaskCore({
          task: current, expectedVersion, nextState, actor, evidence, now,
        });
        nextTaskJson = serializeBounded(next, "task");
      } catch (error) {
        // The verified assertion has already been consumed in this transaction.
        // Convert known domain/payload validation failures into a return value so
        // the JTI consumption commits while task and outbox state remain unchanged.
        if (typeof error?.code !== "string") throw error;
        return { updated: false, reason: error.code };
      }
      sql.exec(
        "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = ?",
        next.state, next.version, nextTaskJson, next.updatedAt, taskId, tenantId, projectId, expectedVersion, expectedState,
      );
      const persisted = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persisted || persisted.version !== next.version || persisted.state !== next.state ||
          persisted.task_json !== canonicalJson(next)) {
        throw fail("Task transition persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      let outboxResult = null;
      if (normalizedOutboxInput !== null) {
        outboxResult = enqueueOutboxInTransaction(sql, normalizedOutboxInput);
        if (outboxResult.conflict) throw fail("Outbox idempotency conflict; task transition rolled back.", "OUTBOX_CONFLICT");
      }
      if (isTerminalTaskState(next.state)) {
        sql.exec(
          "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND worker_id = ? AND lease_generation = ?",
          now, taskId, tenantId, projectId, workerId, leaseGeneration,
        );
        const releasedLease = sql.exec(
          "SELECT worker_id, lease_until, lease_generation FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, tenantId, projectId,
        ).toArray()[0];
        if (!releasedLease || releasedLease.worker_id !== null || releasedLease.lease_until !== 0 ||
            releasedLease.lease_generation !== leaseGeneration) {
          throw fail("Terminal Task transition failed to invalidate its execution Lease; transaction rolled back.", "LEASE_TERMINALIZATION_FAILED");
        }
        syncClaimCandidateInTransaction(sql, taskId);
      }
      return { updated: true, task: next, outbox: outboxResult };
    });
  }

  async recordMessage({ messageId, taskId, tenantId, projectId, inputHash, envelope, workerId, workerAssertion, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { accepted: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(messageId, "messageId");
    identifier(taskId, "taskId");
    hash(inputHash, "inputHash");
    timestamp(now);
    if (typeof workerId !== "string" || workerId.length === 0) {
      return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
    }
    identifier(workerId, "workerId");
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "recordMessage", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion) return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
    // Authenticate the sender before inspecting the untrusted message envelope.
    // Time-dependent envelope validation uses the issuer's effective high-water time.
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
      }
      now = consumedNowMs;
      let payloadRejectionReason = null;
      let envelopeJson;
      try {
        serializeBounded(envelope, "message envelope");
      } catch (error) {
        payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_MESSAGE";
      }
      if (!payloadRejectionReason) {
        const authenticatedSender = { id: verifiedAssertion.actorId, authenticated: true, identityVerified: true };
        if (!envelope || typeof envelope !== "object" || envelope.senderId !== authenticatedSender.id) {
          payloadRejectionReason = "SENDER_IDENTITY_MISMATCH";
        } else if (envelope.messageId !== messageId || envelope.taskId !== taskId) {
          payloadRejectionReason = "MESSAGE_ENVELOPE_MISMATCH";
        } else {
          let validatedEnvelope;
          try {
            validatedEnvelope = validateMessageEnvelope(envelope, { now, authenticatedSender });
          } catch (error) {
            payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_MESSAGE";
          }
          if (!payloadRejectionReason && validatedEnvelope.inputHash !== inputHash) {
            payloadRejectionReason = "MESSAGE_ENVELOPE_MISMATCH";
          }
          if (!payloadRejectionReason) {
            try {
              envelopeJson = serializeBounded(validatedEnvelope, "validated message envelope");
            } catch (error) {
              payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_MESSAGE";
            }
          }
        }
      }
      if (payloadRejectionReason) {
        return { accepted: false, reason: payloadRejectionReason };
      }
      const task = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!task) return { accepted: false, reason: "TASK_NOT_FOUND" };
      const existing = sql.exec(
        "SELECT * FROM orchestrator_processed_messages WHERE message_id = ? AND tenant_id = ? AND project_id = ?",
        messageId, tenantId, projectId,
      ).toArray()[0];
      if (existing) {
        if (existing.task_id === taskId && existing.input_hash === inputHash &&
            existing.envelope_json === envelopeJson) {
          return { accepted: false, replay: true, messageId };
        }
        return { accepted: false, conflict: true, reason: "MESSAGE_ID_CONFLICT" };
      }
      // message_id remains globally unique for backward compatibility. Detect
      // a foreign-scope collision before INSERT so callers receive an opaque
      // conflict instead of a SQLite constraint exception or row disclosure.
      const globalMessageId = sql.exec(
        "SELECT message_id FROM orchestrator_processed_messages WHERE message_id = ?",
        messageId,
      ).toArray()[0];
      if (globalMessageId) {
        return { accepted: false, conflict: true, reason: "MESSAGE_ID_CONFLICT" };
      }
      sql.exec(
        "INSERT INTO orchestrator_processed_messages (message_id, task_id, input_hash, envelope_json, received_at, status, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, 'ACCEPTED', ?, ?)",
        messageId, taskId, inputHash, envelopeJson, now, tenantId, projectId,
      );
      return { accepted: true, messageId, taskId };
    });
  }

  async claimTask({ workerId, workerAssertion, leaseMs, now, taskId, tenantId, projectId, reconciliationEvidence } = {}) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { claimed: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(workerId, "workerId");
    validLeaseMs(leaseMs);
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "claimTask", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion) return { claimed: false, reason: "ORCHESTRATOR_REQUIRED" };
    const sql = this.ctx.storage.sql;
    if (taskId !== undefined) identifier(taskId, "taskId");

    const verifiedReconciliationEvidence = reconciliationEvidence
      ? await verifyReconciliationEvidence(
        this.env?.LEDGER_RECONCILIATION_EVIDENCE_KEYS,
        this.env?.LEDGER_RECONCILIATION_EVIDENCE_ISSUERS,
        reconciliationEvidence,
        { taskId: taskId ?? reconciliationEvidence?.taskId, tenantId, projectId, nowMs: now },
      )
      : null;
    const hasReconciliationEvidence = Boolean(verifiedReconciliationEvidence);
    const reconciliationEvidenceHash = hasReconciliationEvidence
      ? await sha256Canonical(reconciliationEvidence)
      : null;
    return this.ctx.storage.transactionSync(() => {
      // Use only the Durable Object wall clock after all asynchronous crypto/hash work.
      // The request's caller-supplied "now" must never advance this clock domain.
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:" + workerId,
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const confirmedNowMs = advanceLedgerClock(
        sql, commitTimeCandidateMs, "worker:" + workerId,
      );
      if (confirmedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = confirmedNowMs;
      if (hasReconciliationEvidence &&
          !isReconciliationEvidenceTimeValidAt(verifiedReconciliationEvidence, now)) {
        return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
      }
      pruneConsumedReconciliationEvidenceInTransaction(sql, tenantId, projectId, now);
      let row;
      if (taskId) {
        row = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND state IN ('SCHEDULED','RUNNING','VERIFYING') ORDER BY created_at, task_id LIMIT 1",
          taskId, tenantId, projectId,
        ).toArray()[0];
      } else {
        // The primary scheduler path reads only unleased rows from the
        // executor/order candidate index. An expired worker-owned lease is
        // considered only through the single task bound by reconciliation
        // evidence, avoiding an unbounded scan of leased tasks.
        reconcileClaimCandidatesInBoundedBatch(sql, workerId, tenantId, projectId, now);
        let candidateRow = sql.exec(
          "SELECT task.* FROM orchestrator_claim_candidates AS candidate INNER JOIN orchestrator_tasks AS task ON task.task_id = candidate.task_id WHERE candidate.executor_id = ? AND candidate.tenant_id = ? AND candidate.project_id = ? AND task.tenant_id = ? AND task.project_id = ? ORDER BY candidate.created_at, candidate.task_id LIMIT 1",
          workerId, tenantId, projectId, tenantId, projectId,
        ).toArray()[0];
        let evidenceRow;
        if (hasReconciliationEvidence) {
          evidenceRow = sql.exec(
            "SELECT task.* FROM orchestrator_tasks AS task INNER JOIN orchestrator_execution_leases AS lease ON lease.task_id = task.task_id WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? AND lease.tenant_id = ? AND lease.project_id = ? AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? AND lease.worker_id = ? AND lease.lease_until <= ? AND lease.lease_generation = ? LIMIT 1",
            verifiedReconciliationEvidence.taskId, tenantId, projectId, tenantId, projectId, workerId, verifiedReconciliationEvidence.previousOwnerId, now, verifiedReconciliationEvidence.priorGeneration,
          ).toArray()[0];
        }
        row = candidateRow;
        if (evidenceRow && (!row ||
            evidenceRow.created_at < row.created_at ||
            (evidenceRow.created_at === row.created_at && evidenceRow.task_id < row.task_id))) {
          row = evidenceRow;
        }
      }

      if (!row) {
        let assigneeMismatch = false;
        let blockedByReconciliation = false;
        if (!taskId) {
          const hasAssignedTask = Boolean(sql.exec(
            "SELECT 1 FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND state IN ('SCHEDULED','RUNNING','VERIFYING') AND COALESCE(json_extract(task_json, '$.executorId'), json_extract(task_json, '$.assignedAgentId')) = ? LIMIT 1",
            tenantId, projectId, workerId,
          ).toArray()[0]);
          if (!hasAssignedTask) {
            assigneeMismatch = Boolean(sql.exec(
              "SELECT 1 FROM orchestrator_tasks WHERE tenant_id = ? AND project_id = ? AND state IN ('SCHEDULED','RUNNING','VERIFYING') LIMIT 1",
              tenantId, projectId,
            ).toArray()[0]);
          }
          blockedByReconciliation = Boolean(sql.exec(
            "SELECT 1 FROM orchestrator_tasks AS task INNER JOIN orchestrator_execution_leases AS lease ON lease.task_id = task.task_id WHERE task.tenant_id = ? AND task.project_id = ? AND lease.tenant_id = ? AND lease.project_id = ? AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? AND lease.worker_id IS NOT NULL AND lease.lease_until <= ? AND (? = 0 OR lease.task_id != ? OR lease.lease_generation != ? OR lease.worker_id != ?) LIMIT 1",
            tenantId, projectId, tenantId, projectId, workerId, now, hasReconciliationEvidence ? 1 : 0,
            hasReconciliationEvidence ? verifiedReconciliationEvidence.taskId : "",
            hasReconciliationEvidence ? verifiedReconciliationEvidence.priorGeneration : -1,
            hasReconciliationEvidence ? verifiedReconciliationEvidence.previousOwnerId : "",
          ).toArray()[0]);
        }
        return {
          claimed: false,
          reason: blockedByReconciliation ? "RECONCILIATION_REQUIRED"
            : assigneeMismatch ? "ASSIGNEE_MISMATCH"
            : "NO_TASK_AVAILABLE",
        };
      }

      const taskProjection = taskFromRow(row);
      const assignedAgentId = taskProjection.executorId ?? taskProjection.assignedAgentId;
      if (typeof assignedAgentId !== "string" || assignedAgentId !== workerId) {
        return { claimed: false, reason: "ASSIGNEE_MISMATCH" };
      }

      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        row.task_id, tenantId, projectId,
      ).toArray()[0];
      let generation = 1;
      let reconciliationRequired = false;
      if (lease) {
        if (lease.worker_id !== null && lease.lease_until > now) {
          return { claimed: false, reason: "NO_TASK_AVAILABLE" };
        }
        generation = lease.lease_generation + 1;
        if (lease.worker_id !== null && lease.lease_until <= now) {
          if (!hasReconciliationEvidence ||
              verifiedReconciliationEvidence.taskId !== row.task_id ||
              verifiedReconciliationEvidence.previousOwnerId !== lease.worker_id ||
              verifiedReconciliationEvidence.priorGeneration !== lease.lease_generation) {
            return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
          }
          reconciliationRequired = true;
        }
      }

      if (reconciliationRequired && sql.exec(
        "SELECT 1 FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
        verifiedReconciliationEvidence.evidenceId,
      ).toArray()[0]) {
        return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
      }
      if (!consumeWorkerAssertion(sql, verifiedAssertion, now)) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (reconciliationRequired) {
        sql.exec(
          "INSERT INTO orchestrator_consumed_reconciliation_evidence (evidence_id, evidence_hash, task_id, prior_generation, issuer, issued_at, expires_at, consumed_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          verifiedReconciliationEvidence.evidenceId,
          reconciliationEvidenceHash,
          verifiedReconciliationEvidence.taskId,
          verifiedReconciliationEvidence.priorGeneration,
          verifiedReconciliationEvidence.issuer,
          verifiedReconciliationEvidence.issuedAt,
          verifiedReconciliationEvidence.expiresAt,
          now,
          tenantId,
          projectId,
        );
      }
      if (lease) {
        sql.exec(
          "UPDATE orchestrator_execution_leases SET worker_id = ?, lease_generation = ?, lease_until = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
          workerId, generation, now + leaseMs, now, row.task_id, tenantId, projectId, lease.lease_generation,
        );
      } else {
        sql.exec(
          "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, ?, 1, ?, ?, ?, ?)",
          row.task_id, workerId, now + leaseMs, now, tenantId, projectId,
        );
      }
      syncClaimCandidateInTransaction(sql, row.task_id);
      return {
        claimed: true,
        task: taskProjection,
        workerId,
        leaseGeneration: generation,
        leaseUntil: now + leaseMs,
        reconciliationRequired,
      };
    });
  }

  async advanceAgentRound({ taskId, tenantId, projectId, expectedVersion, expectedRound, nextRound, workerId, workerAssertion, leaseGeneration, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { advanced: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "advanceAgentRound", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion) return { advanced: false, reason: "ORCHESTRATOR_REQUIRED" };
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
        !Number.isSafeInteger(expectedRound) || expectedRound < 0 ||
        !Number.isSafeInteger(nextRound) || nextRound < 1 ||
        !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      return { advanced: false, reason: "INVALID_AGENT_ROUND" };
    }
    if (nextRound > 4) return { advanced: false, reason: "AGENT_ROUND_LIMIT" };
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { advanced: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!row) return { advanced: false, reason: "NOT_FOUND" };
      const current = taskFromRow(row);
      if (row.version !== expectedVersion || (current.agentRound ?? 0) !== expectedRound) {
        return { advanced: false, reason: "VERSION_OR_ROUND_CONFLICT", task: current };
      }
      if (now < current.updatedAt) return { advanced: false, reason: "INVALID_TIMESTAMP", task: current };
      if (!["SCHEDULED", "RUNNING"].includes(current.state)) {
        return { advanced: false, reason: "TASK_NOT_ROUND_ELIGIBLE", task: current };
      }
      try {
        assertAgentRoundLimit({ currentRound: expectedRound, nextRound });
      } catch (error) {
        return { advanced: false, reason: error?.code ?? "INVALID_AGENT_ROUND" };
      }
      const assignedAgentId = current.executorId ?? current.assignedAgentId;
      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (assignedAgentId !== workerId || !lease || lease.worker_id !== workerId ||
          lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { advanced: false, reason: "LEASE_FENCE_MISMATCH", task: current };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { advanced: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      const next = {
        ...current,
        agentRound: nextRound,
        version: current.version + 1,
        updatedAt: now,
        lastAgentRound: { from: expectedRound, to: nextRound, workerId, leaseGeneration, occurredAt: now },
      };
      sql.exec(
        "UPDATE orchestrator_tasks SET version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ?",
        next.version, serializeBounded(next, "task"), now, taskId, tenantId, projectId, expectedVersion,
      );
      const persisted = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persisted || persisted.version !== next.version || persisted.task_json !== canonicalJson(next)) {
        throw fail("Agent round persistence verification failed; transaction rolled back.", "PERSISTENCE_VERIFICATION_FAILED");
      }
      return { advanced: true, task: next };
    });
  }

  async renewLease({ taskId, tenantId, projectId, workerId, workerAssertion, leaseGeneration, leaseMs, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { renewed: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) throw fail("leaseGeneration must be positive.");
    validLeaseMs(leaseMs);
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "renewLease", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion) return { renewed: false, reason: "ORCHESTRATOR_REQUIRED" };
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      const task = taskRow ? taskFromRow(taskRow) : null;
      if (task && !["SCHEDULED", "RUNNING", "VERIFYING"].includes(task.state)) {
        return { renewed: false, reason: "TASK_NOT_LEASE_ELIGIBLE" };
      }
      if (task) {
        const assignedAgentId = task.executorId ?? task.assignedAgentId;
        if (assignedAgentId !== workerId) {
          return { renewed: false, reason: "ASSIGNEE_MISMATCH" };
        }
      }
      const lease = taskRow ? sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0] : null;
      if (!lease || lease.worker_id !== workerId || lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { renewed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      sql.exec(
        "UPDATE orchestrator_execution_leases SET lease_until = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND worker_id = ? AND lease_generation = ?",
        now + leaseMs, now, taskId, tenantId, projectId, workerId, leaseGeneration,
      );
      return { renewed: true, leaseUntil: now + leaseMs, leaseGeneration };
    });
  }

  async releaseLease({ taskId, tenantId, projectId, workerId, workerAssertion, leaseGeneration, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { released: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) throw fail("leaseGeneration must be positive.");
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "releaseLease", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion) return { released: false, reason: "ORCHESTRATOR_REQUIRED" };
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { released: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!taskRow) return { released: false, reason: "LEASE_FENCE_MISMATCH" };
      const current = taskFromRow(taskRow);
      const assignedAgentId = current.executorId ?? current.assignedAgentId;
      if (assignedAgentId !== workerId) {
        return { released: false, reason: "ASSIGNEE_MISMATCH" };
      }
      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!lease || lease.worker_id !== workerId || lease.lease_generation !== leaseGeneration || lease.lease_until <= now) {
        return { released: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { released: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      sql.exec(
        "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND worker_id = ? AND lease_generation = ?",
        now, taskId, tenantId, projectId, workerId, leaseGeneration,
      );
      syncClaimCandidateInTransaction(sql, taskId);
      return { released: true, leaseGeneration };
    });
  }

  async enqueueOutbox(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw fail("outbox input must be an object.");
    }
    if (!hasTenantProjectScope(input.tenantId, input.projectId)) {
      return { enqueued: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    let now = timestamp(input.now);
    if (typeof input.workerId !== "string" || input.workerId.length === 0) {
      return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    identifier(input.workerId, "workerId");
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, input.workerAssertion, "enqueueOutbox", {
      tenantId: input.tenantId, projectId: input.projectId, taskId: input.taskId, actorId: input.workerId, now,
    });
    if (!verifiedAssertion) return { enqueued: false, reason: "ORCHESTRATOR_REQUIRED" };
    // Validate and serialize the untrusted payload only after worker authentication.
    let normalized;
    let payloadRejectionReason = null;
    try {
      normalized = validateOutboxInput(input);
    } catch (error) {
      payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_EVENT";
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      normalized.now = now;
      if (payloadRejectionReason) {
        return { enqueued: false, reason: payloadRejectionReason };
      }
      if (!sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        normalized.taskId, input.tenantId, input.projectId,
      ).toArray()[0]) {
        return { enqueued: false, reason: "TASK_NOT_FOUND" };
      }
      return enqueueOutboxInTransaction(sql, normalized);
    });
  }

  async claimOutbox({ workerId, workerAssertion, leaseMs, now } = {}) {
    identifier(workerId, "workerId");
    validLeaseMs(leaseMs);
    timestamp(now);
    if (workerId !== "orchestrator-outbox-publisher") {
      return { claimed: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "claimOutbox", {
      tenantId: "platform",
      projectId: "outbox-publisher",
      taskId: null,
      actorId: workerId,
      now,
    });
    if (!verifiedAssertion) {
      return { claimed: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const effectiveNowMs = advanceLedgerClock(sql, consumedNowMs, "worker:" + workerId);
      if (effectiveNowMs === null) return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec(
        "SELECT * FROM orchestrator_outbox_events WHERE (status = 'PENDING' AND retry_state != 'DEAD_LETTER' AND next_attempt_at <= ?) OR (status = 'IN_PROGRESS' AND retry_state != 'DEAD_LETTER' AND lease_until <= ?) ORDER BY created_at LIMIT 1",
        now, now,
      ).toArray()[0];
      if (!row) return { claimed: false, reason: "NO_OUTBOX_AVAILABLE" };
      if (row.attempts >= MAX_OUTBOX_ATTEMPTS) {
        sql.exec(
          "UPDATE orchestrator_outbox_events SET status = 'PENDING', retry_state = 'DEAD_LETTER', dead_lettered_at = ?, lease_worker_id = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND lease_generation = ?",
          now, now, row.event_id, row.lease_generation,
        );
        const deadLetter = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", row.event_id).toArray()[0];
        return { claimed: false, deadLettered: true, reason: "OUTBOX_MAX_ATTEMPTS", event: outboxFromRow(deadLetter) };
      }
      const reclaimed = row.status === "IN_PROGRESS";
      const generation = row.lease_generation + 1;
      sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'IN_PROGRESS', retry_state = 'READY', next_attempt_at = 0, attempts = attempts + 1, lease_worker_id = ?, lease_generation = ?, lease_until = ?, updated_at = ? WHERE event_id = ? AND lease_generation = ?",
        workerId, generation, now + leaseMs, now, row.event_id, row.lease_generation,
      );
      const updated = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", row.event_id).toArray()[0];
      return {
        claimed: true,
        event: outboxFromRow(updated),
        workerId,
        leaseGeneration: generation,
        leaseUntil: now + leaseMs,
        reconciliationRequired: reclaimed,
      };
    });
  }

  async failOutbox({ eventId, workerId, workerAssertion, leaseGeneration, retryable = true, errorCode, now }) {
    identifier(eventId, "eventId");
    identifier(workerId, "workerId");
    timestamp(now);
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    if (typeof retryable !== "boolean" || typeof errorCode !== "string" ||
        !/^[A-Z0-9_]{1,64}$/.test(errorCode)) {
      throw fail("retryable and errorCode are invalid.");
    }
    if (workerId !== "orchestrator-outbox-publisher") {
      return { failed: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "failOutbox", {
      tenantId: "platform",
      projectId: "outbox-publisher",
      taskId: null,
      actorId: workerId,
      now,
    });
    if (!verifiedAssertion) {
      return { failed: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const effectiveNowMs = advanceLedgerClock(sql, consumedNowMs, "worker:" + workerId);
      if (effectiveNowMs === null) return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      if (!row || row.status !== "IN_PROGRESS" || row.lease_worker_id !== workerId ||
          row.lease_generation !== leaseGeneration || row.lease_until <= now) {
        return { failed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      const deadLettered = !retryable || row.attempts >= MAX_OUTBOX_ATTEMPTS;
      const retryScheduled = !deadLettered;
      const delay = retryScheduled
        ? Math.min(OUTBOX_RETRY_MAX_MS, OUTBOX_RETRY_BASE_MS * (2 ** Math.max(0, row.attempts - 1)))
        : 0;
      const nextAttemptAt = retryScheduled ? now + delay : 0;
      sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'PENDING', retry_state = ?, next_attempt_at = ?, last_error_code = ?, dead_lettered_at = ?, lease_worker_id = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND status = 'IN_PROGRESS' AND lease_worker_id = ? AND lease_generation = ?",
        deadLettered ? "DEAD_LETTER" : "RETRY_WAIT",
        nextAttemptAt,
        errorCode,
        deadLettered ? now : null,
        now,
        eventId,
        workerId,
        leaseGeneration,
      );
      const updated = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      return {
        failed: true,
        retryScheduled,
        deadLettered,
        nextAttemptAt: retryScheduled ? nextAttemptAt : null,
        event: outboxFromRow(updated),
      };
    });
  }

  async completeOutbox({ eventId, workerId, workerAssertion, leaseGeneration, now }) {
    identifier(eventId, "eventId");
    identifier(workerId, "workerId");
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    timestamp(now);
    if (workerId !== "orchestrator-outbox-publisher") {
      return { completed: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "completeOutbox", {
      tenantId: "platform",
      projectId: "outbox-publisher",
      taskId: null,
      actorId: workerId,
      now,
    });
    if (!verifiedAssertion) {
      return { completed: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const effectiveNowMs = advanceLedgerClock(sql, consumedNowMs, "worker:" + workerId);
      if (effectiveNowMs === null) {
        return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = effectiveNowMs;
      const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      if (!row) return { completed: false, reason: "LEASE_FENCE_MISMATCH" };

      if (row.status === "COMPLETED") {
        if (row.lease_generation !== leaseGeneration) {
          return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
        }
        const receipt = sql.exec(
          "SELECT event_type, schema_version, consumer_id, lease_generation FROM orchestrator_outbox_receipts WHERE event_id = ?",
          eventId,
        ).toArray()[0] ?? null;
        if (!receipt || receipt.lease_generation === 0) {
          return { completed: false, reason: "OUTBOX_RECEIPT_REQUIRED" };
        }
        if (receipt.lease_generation !== leaseGeneration ||
            row.lease_worker_id !== null || row.lease_until !== 0) {
          return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
        }
        if (receipt.event_type !== row.event_type || receipt.schema_version !== 1 ||
            receipt.consumer_id !== "orchestrator-outbox-consumer") {
          return { completed: false, reason: "OUTBOX_RECEIPT_UNTRUSTED" };
        }
        return { completed: true, replay: true, eventId, leaseGeneration };
      }

      if (row.status !== "IN_PROGRESS" || row.lease_worker_id !== workerId ||
          row.lease_generation !== leaseGeneration || row.lease_until <= now) {
        return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
      }

      const receipt = sql.exec(
        "SELECT event_type, schema_version, consumer_id, lease_generation FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).toArray()[0] ?? null;
      if (!receipt || receipt.lease_generation === 0) {
        return { completed: false, reason: "OUTBOX_RECEIPT_REQUIRED" };
      }
      if (receipt.lease_generation !== leaseGeneration) {
        return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      if (receipt.event_type !== row.event_type || receipt.schema_version !== 1 ||
          receipt.consumer_id !== "orchestrator-outbox-consumer") {
        return { completed: false, reason: "OUTBOX_RECEIPT_UNTRUSTED" };
      }
      // Receipt insertion and Outbox settlement are one transaction. An
      // IN_PROGRESS row with a pre-existing Receipt is an inconsistent state;
      // do not repair it by completing outside the original atomic operation.
      return { completed: false, reason: "OUTBOX_RECEIPT_STATE_INCONSISTENT" };
    });
  }

  async recordOutboxReceipt({
    eventId, eventType, idempotencyKey, taskId, tenantId, projectId, payload, createdAt,
    schemaVersion, envelopeSha256, consumerId, workerAssertion, leaseGeneration, now,
  } = {}) {
    identifier(eventId, "eventId");
    identifier(eventType, "eventType");
    identifier(tenantId, "tenantId");
    identifier(projectId, "projectId");
    identifier(idempotencyKey, "idempotencyKey");
    identifier(taskId, "taskId");
    timestamp(createdAt, "createdAt");
    hash(envelopeSha256, "envelopeSha256");
    timestamp(now);
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      throw fail("leaseGeneration must be positive.");
    }
    if (schemaVersion !== 1 || consumerId !== "orchestrator-outbox-consumer") {
      return { recorded: false, reason: "INVALID_OUTBOX_RECEIPT" };
    }
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "recordOutboxReceipt", {
      tenantId,
      projectId,
      taskId,
      actorId: consumerId,
      eventId,
      eventType,
      idempotencyKey,
      leaseGeneration,
      createdAt,
      schemaVersion,
      envelopeSha256,
      now,
    });
    if (!verifiedAssertion) {
      return { recorded: false, reason: "ORCHESTRATOR_REQUIRED" };
    }

    // Authenticate the consumer before inspecting the untrusted receipt payload.
    // The JTI is consumed within the same transaction as Receipt + Event settlement;
    // any SQLite failure rolls back all three changes.
    let payloadJson;
    let payloadRejectionReason = null;
    try {
      payloadJson = serializeBounded(payload, "outbox receipt payload");
    } catch (error) {
      payloadRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_OUTBOX_RECEIPT";
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (payloadRejectionReason) {
        return { recorded: false, reason: payloadRejectionReason };
      }
      const source = sql.exec(
        "SELECT event_type, idempotency_key, task_id, payload_json, created_at, tenant_id, project_id, status, lease_worker_id, lease_generation, lease_until FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).toArray()[0];
      if (!source || source.event_type !== eventType ||
          source.idempotency_key !== idempotencyKey || source.task_id !== taskId ||
          source.tenant_id !== tenantId || source.project_id !== projectId ||
          source.payload_json !== payloadJson || source.created_at !== createdAt) {
        return { recorded: false, reason: "OUTBOX_SOURCE_NOT_FOUND" };
      }

      const existing = sql.exec(
        "SELECT * FROM orchestrator_outbox_receipts WHERE event_id = ?",
        eventId,
      ).toArray()[0];
      if (existing) {
        const sameReceipt = existing.event_type === eventType &&
          existing.schema_version === schemaVersion &&
          existing.envelope_sha256 === envelopeSha256 &&
          existing.consumer_id === consumerId;
        if (!sameReceipt) {
          return { recorded: false, conflict: true, reason: "OUTBOX_EVENT_ID_CONFLICT" };
        }
        if (existing.lease_generation === 0) {
          return { recorded: false, blocked: true, reason: "LEGACY_OUTBOX_RECEIPT_UNVERIFIED" };
        }
        if (source.status === "COMPLETED" &&
            source.lease_generation === existing.lease_generation &&
            existing.lease_generation === leaseGeneration &&
            source.lease_worker_id === null && source.lease_until === 0) {
          return { recorded: false, replay: true, eventId, leaseGeneration };
        }
        return {
          recorded: false,
          blocked: true,
          reason: existing.lease_generation !== leaseGeneration ||
            source.lease_generation !== existing.lease_generation
            ? "OUTBOX_RECEIPT_GENERATION_MISMATCH"
            : "OUTBOX_RECEIPT_STATE_INCONSISTENT",
        };
      }

      if (source.status !== "IN_PROGRESS" || source.lease_worker_id === null ||
          source.lease_generation !== leaseGeneration || source.lease_until <= now) {
        return { recorded: false, blocked: true, reason: "OUTBOX_LEASE_FENCE_MISMATCH" };
      }

      if (eventType === "task.created" || eventType === "task.transitioned") {
        const receiptPayload = parseJson(source.payload_json, "outbox receipt payload");
        if (!Number.isSafeInteger(receiptPayload?.version) || receiptPayload.version < 1) {
          return { recorded: false, blocked: true, reason: "OUTBOX_TASK_VERSION_REQUIRED" };
        }
        const currentTask = sql.exec(
          "SELECT state, version FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          taskId, source.tenant_id, source.project_id,
        ).toArray()[0];
        if (!currentTask || currentTask.version !== receiptPayload.version ||
            currentTask.state === "CANCELLED" || currentTask.state === "QUARANTINED") {
          return { recorded: false, blocked: true, reason: "TASK_VERSION_FENCED" };
        }
      }

      sql.exec(
        "INSERT INTO orchestrator_outbox_receipts (event_id, event_type, schema_version, envelope_sha256, consumer_id, received_at, lease_generation, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        eventId, eventType, schemaVersion, envelopeSha256, consumerId, now, leaseGeneration,
        source.tenant_id, source.project_id,
      );
      sql.exec(
        "UPDATE orchestrator_outbox_events SET status = 'COMPLETED', lease_worker_id = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND status = 'IN_PROGRESS' AND lease_generation = ? AND lease_until > ?",
        now, eventId, leaseGeneration, now,
      );
      const completed = sql.exec(
        "SELECT status, lease_worker_id, lease_generation, lease_until FROM orchestrator_outbox_events WHERE event_id = ?",
        eventId,
      ).toArray()[0];
      if (!completed || completed.status !== "COMPLETED" || completed.lease_worker_id !== null ||
          completed.lease_generation !== leaseGeneration || completed.lease_until !== 0) {
        throw fail("Outbox receipt settlement verification failed; transaction rolled back.", "OUTBOX_RECEIPT_SETTLEMENT_FAILED");
      }
      return { recorded: true, completed: true, eventId, leaseGeneration };
    });
  }

  async recordOutboxDeadLetter({
    queueName, messageId, messageAttempts, messageTimestamp, body,
    bodySha256, archiverId, workerAssertion, now,
  } = {}) {
    identifier(queueName, "queueName");
    identifier(messageId, "messageId");
    if (!Number.isSafeInteger(messageAttempts) || messageAttempts < 1 || messageAttempts > 100) {
      throw fail("messageAttempts must be an integer between 1 and 100.");
    }
    timestamp(messageTimestamp, "messageTimestamp");
    timestamp(now);
    if (archiverId !== "orchestrator-outbox-dlq-archiver") {
      return { recorded: false, reason: "INVALID_DEAD_LETTER_ARCHIVER" };
    }
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "recordOutboxDeadLetter", {
      tenantId: "platform",
      projectId: "outbox-dlq-archiver",
      taskId: null,
      actorId: archiverId,
      now,
    });
    if (!verifiedAssertion) {
      return { recorded: false, reason: "ORCHESTRATOR_REQUIRED" };
    }
    // Authenticate the archiver before inspecting untrusted payload content.
    // Consume its one-time assertion even when the authenticated body is rejected.
    let bodyJson;
    let bodyRejectionReason = null;
    let bodyHashMatches = false;
    try {
      bodyJson = serializeBounded(body, "dead-letter body");
      hash(bodySha256, "bodySha256");
      const expectedSha256 = await sha256Canonical({
        queueName, messageId, messageAttempts, messageTimestamp, body: JSON.parse(bodyJson),
      });
      bodyHashMatches = expectedSha256 === bodySha256;
      if (!bodyHashMatches) {
        bodyRejectionReason = "DEAD_LETTER_HASH_MISMATCH";
      }
    } catch (error) {
      bodyRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_DEAD_LETTER";
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (bodyRejectionReason) {
        return { recorded: false, reason: bodyRejectionReason };
      }
      const existing = sql.exec(
        "SELECT * FROM orchestrator_outbox_dead_letters WHERE source_queue = ? AND message_id = ?",
        queueName, messageId,
      ).toArray()[0];
      if (existing) {
        if (existing.message_attempts === messageAttempts &&
            existing.message_timestamp === messageTimestamp &&
            existing.body_sha256 === bodySha256 && existing.body_json === bodyJson) {
          return { recorded: false, replay: true, messageId };
        }
        return { recorded: false, conflict: true, reason: "DEAD_LETTER_MESSAGE_ID_CONFLICT" };
      }
      sql.exec(
        "INSERT INTO orchestrator_outbox_dead_letters (source_queue, message_id, message_attempts, message_timestamp, body_sha256, body_json, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        queueName, messageId, messageAttempts, messageTimestamp, bodySha256, bodyJson, now,
      );
      return { recorded: true, messageId };
    });
  }


  lookupOwnerCommandReceipt(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { found: false, reason: "INVALID_OWNER_RECEIPT_LOOKUP" };
    }
    try {
      const deliveryId = identifier(input.deliveryId, "deliveryId");
      const commentId = identifier(input.commentId, "commentId");
      const bodySha256 = hash(input.bodySha256, "bodySha256");
      const commandHash = hash(input.commandHash, "commandHash");
      const rows = this.ctx.storage.sql.exec(
        "SELECT delivery_id, comment_id, body_sha256, command_hash, result_json FROM orchestrator_owner_command_receipts WHERE delivery_id = ? OR comment_id = ?",
        deliveryId, commentId,
      ).toArray();
      if (rows.length === 0) return { found: false };
      if (rows.length !== 1) return { found: true, conflict: true, reason: "OWNER_RECEIPT_CONFLICT" };
      const row = rows[0];
      if ((row.delivery_id === deliveryId || row.comment_id === commentId) &&
          row.body_sha256 === bodySha256 && row.command_hash === commandHash) {
        return {
          found: true,
          replay: true,
          result: parseJson(row.result_json, "Owner command receipt"),
        };
      }
      return { found: true, conflict: true, reason: "OWNER_RECEIPT_CONFLICT" };
    } catch {
      return { found: false, reason: "LEDGER_TRANSACTION_FAILED" };
    }
  }

  async executeOwnerCommand(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { applied: false, reason: "INVALID_OWNER_COMMAND" };
    }
    let { assertion, assertionContext, command, bodySha256, provenance, workerAssertion, now } = input;
    try {
      timestamp(now);
      if (!command || typeof command !== "object" || Array.isArray(command) ||
          Object.keys(command).sort().join(",") !== "eventId,operation,reason,taskId" ||
          !["cancel", "quarantine", "release"].includes(command.operation)) {
        return { applied: false, reason: "INVALID_OWNER_COMMAND" };
      }
      identifier(command.taskId, "taskId");
      identifier(command.eventId, "eventId");
      if (command.eventId.length > 140 || typeof command.reason !== "string" ||
          command.reason.length < 1 || command.reason.length > 240 ||
          command.reason.trim() !== command.reason ||
          /[\u0000-\u001f\u007f]/.test(command.reason) ||
          /\b(?:secret|token|password|credential|api[_-]?key|private[_-]?key)\b\s*[:=]/i.test(command.reason)) {
        return { applied: false, reason: "INVALID_OWNER_COMMAND" };
      }
      hash(bodySha256, "bodySha256");
      if (!provenance || typeof provenance !== "object" || Array.isArray(provenance) ||
          provenance.eventName !== "issue_comment.created" ||
          provenance.repository !== this.env?.GITHUB_WEBHOOK_REPOSITORY ||
          typeof provenance.repository !== "string" ||
          !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(provenance.repository) ||
          !Number.isSafeInteger(provenance.issueNumber) || provenance.issueNumber < 1) {
        return { applied: false, reason: "INVALID_OWNER_PROVENANCE" };
      }
      timestamp(provenance.commentCreatedAt, "commentCreatedAt");
      if (!assertionContext || typeof assertionContext !== "object" || Array.isArray(assertionContext)) {
        return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
      }
      const context = {
        actorId: assertionContext.actorId,
        repositoryId: assertionContext.repositoryId,
        taskId: command.taskId,
        operation: command.operation,
        deliveryId: assertionContext.deliveryId,
        commentId: assertionContext.commentId,
        commandHash: await sha256Canonical({ eventId: command.eventId, operation: command.operation, reason: command.reason, taskId: command.taskId }),
      };
      if (assertionContext.commandHash !== context.commandHash ||
          context.repositoryId !== Number(this.env?.GITHUB_WEBHOOK_REPOSITORY_ID) ||
          context.actorId !== String(this.env?.GITHUB_WEBHOOK_OWNER_ID ?? "") ||
          typeof context.deliveryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(context.deliveryId) ||
          typeof context.commentId !== "string" || !/^[0-9]{1,20}$/.test(context.commentId)) {
        return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
      }
      let verified = await verifyOwnerAssertion(
        this.env?.LEDGER_OWNER_ASSERTION_KEYS,
        assertion,
        { ...context, nowMs: now },
      );
      const assertionHash = await sha256Canonical({ assertion });
      const sql = this.ctx.storage.sql;
      const scopeTaskRow = sql.exec(
        "SELECT tenant_id, project_id FROM orchestrator_tasks WHERE task_id = ?",
        command.taskId,
      ).toArray()[0] ?? null;
      const runtimeTenantId = scopeTaskRow?.tenant_id ?? "platform";
      const runtimeProjectId = scopeTaskRow?.project_id ?? "owner-command";
      const verifiedRuntimeAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "executeOwnerCommand", {
        tenantId: runtimeTenantId,
        projectId: runtimeProjectId,
        taskId: command.taskId,
        actorId: context.actorId,
        now,
      });
      if (!verifiedRuntimeAssertion) {
        return { applied: false, reason: "ORCHESTRATOR_REQUIRED" };
      }
      const runtimeConsumedNowMs = this.ctx.storage.transactionSync(
        () => consumeWorkerAssertion(sql, verifiedRuntimeAssertion, now),
      );
      if (runtimeConsumedNowMs === null) {
        return { applied: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = runtimeConsumedNowMs;
      const eventType = {
        cancel: "OWNER_TASK_CANCELLED",
        quarantine: "OWNER_TASK_QUARANTINED",
        release: "OWNER_TASK_RELEASED",
      }[command.operation];
      const nextState = {
        cancel: "CANCELLED",
        quarantine: "QUARANTINED",
        release: "VALIDATING",
      }[command.operation];

      for (let attempt = 0; attempt < 3; attempt += 1) {
        // Only a cryptographically verified Owner assertion may move this clock.
        const effectiveNowMs = this.ctx.storage.transactionSync(
          () => advanceLedgerClock(sql, now, "owner"),
        );
        if (effectiveNowMs === null) {
          return { applied: false, reason: "LEDGER_CLOCK_ROLLBACK" };
        }
        now = effectiveNowMs;
        try {
          verified = await verifyOwnerAssertion(
            this.env?.LEDGER_OWNER_ASSERTION_KEYS,
            assertion,
            { ...context, nowMs: now },
          );
        } catch {
          return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
        }
        const taskRow = sql.exec("SELECT * FROM orchestrator_tasks WHERE task_id = ?", command.taskId).toArray()[0] ?? null;
        const currentTask = taskFromRow(taskRow);
        const taskTenantId = taskRow?.tenant_id ?? "__legacy__";
        const taskProjectId = taskRow?.project_id ?? "__legacy__";
        const auditHead = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", taskTenantId, taskProjectId).toArray()[0];
        const previousHash = auditHead?.event_hash ?? null;
        // Expected state/version are derived from this trusted Durable Object
        // snapshot. Never accept caller-supplied CAS fields for privileged actions.
        const expectedVersion = currentTask?.version ?? null;
        const expectedState = currentTask?.state ?? null;
        const transitionAllowed = currentTask && (
          command.operation === "release"
            ? currentTask.state === "QUARANTINED"
            : !["COMPLETED", "FAILED", "CANCELLED"].includes(currentTask.state) &&
              (command.operation !== "quarantine" || currentTask.state !== "QUARANTINED")
        );
        const conflictReason = !currentTask ? "TASK_NOT_FOUND"
          : !transitionAllowed ? "ILLEGAL_OWNER_TRANSITION"
          : null;
        const resultingTask = conflictReason ? null : {
          ...currentTask,
          state: nextState,
          version: currentTask.version + 1,
          updatedAt: now,
        };
        const auditEventId = conflictReason
          ? "owner-rejected-" + command.eventId
          : "owner-" + command.eventId;
        const auditType = conflictReason ? "OWNER_COMMAND_REJECTED" : eventType;
        const auditDetails = conflictReason ? {
          taskId: command.taskId,
          operation: command.operation,
          expectedVersion,
          currentVersion: currentTask?.version ?? null,
          expectedState,
          currentState: currentTask?.state ?? null,
          actorId: context.actorId,
          repositoryId: context.repositoryId,
          deliveryId: context.deliveryId,
          commentId: context.commentId,
          commandHash: context.commandHash,
          repository: provenance.repository,
          issueNumber: provenance.issueNumber,
          eventName: provenance.eventName,
          commentCreatedAt: provenance.commentCreatedAt,
          fromState: currentTask?.state ?? null,
          toState: null,
          reason: conflictReason,
        } : {
          taskId: command.taskId,
          operation: command.operation,
          expectedVersion,
          expectedState,
          resultingVersion: resultingTask.version,
          resultingState: resultingTask.state,
          actorId: context.actorId,
          repositoryId: context.repositoryId,
          deliveryId: context.deliveryId,
          commentId: context.commentId,
          commandHash: context.commandHash,
          repository: provenance.repository,
          issueNumber: provenance.issueNumber,
          eventName: provenance.eventName,
          commentCreatedAt: provenance.commentCreatedAt,
          fromState: currentTask.state,
          toState: resultingTask.state,
          reason: command.reason,
        };
        const detailsJson = serializeBounded(auditDetails, "Owner audit details");
        const eventHash = await sha256Canonical({
          eventId: auditEventId,
          taskId: command.taskId,
          actorId: context.actorId,
          actorRole: "owner",
          eventType: auditType,
          details: auditDetails,
          occurredAt: now,
          previousHash,
        });
        const successResult = conflictReason
          ? { applied: false, conflict: true, reason: conflictReason }
          : {
              applied: true,
              operation: command.operation,
              task: { taskId: resultingTask.taskId, state: resultingTask.state, version: resultingTask.version },
            };
        const resultJson = serializeBounded(successResult, "Owner command result");
        const transactionResult = this.ctx.storage.transactionSync(() => {
          // Recheck inside the state-mutation transaction to close a race with
          // another Owner command advancing the clock during async hashing.
          const transactionNow = advanceLedgerClock(sql, now, "owner");
          if (transactionNow === null) return { clockRollback: true };
          if (transactionNow !== now) return { retry: true, now: transactionNow };
          const priorReceipt = sql.exec(
            "SELECT * FROM orchestrator_owner_command_receipts WHERE delivery_id = ? OR comment_id = ?",
            context.deliveryId, context.commentId,
          ).toArray()[0];
          if (priorReceipt) {
            if ((priorReceipt.delivery_id === context.deliveryId ||
                 priorReceipt.comment_id === context.commentId) &&
                priorReceipt.body_sha256 === bodySha256 &&
                priorReceipt.command_hash === context.commandHash) {
              return { replay: true, result: parseJson(priorReceipt.result_json, "Owner command receipt") };
            }
            return { conflict: true, reason: "OWNER_RECEIPT_CONFLICT" };
          }
          const currentAuditHead = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", taskTenantId, taskProjectId).toArray()[0];
          if ((currentAuditHead?.event_hash ?? null) !== previousHash) return { retry: true };
          const currentRow = sql.exec(
            "SELECT state, version FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            command.taskId, taskTenantId, taskProjectId,
          ).toArray()[0] ?? null;
          if ((currentRow?.version ?? null) !== (taskRow?.version ?? null) ||
              (currentRow?.state ?? null) !== (taskRow?.state ?? null)) return { retry: true };
          const claimedDelivery = sql.exec(
            "SELECT * FROM orchestrator_github_webhook_deliveries WHERE delivery_id = ?",
            context.deliveryId,
          ).toArray()[0];
          if (claimedDelivery) return { conflict: true, reason: "DELIVERY_ALREADY_CLAIMED" };
          const consumed = sql.exec(
            "SELECT jti FROM orchestrator_owner_consumed_assertions WHERE jti = ?",
            verified.jti,
          ).toArray()[0];
          if (consumed) return { conflict: true, reason: "OWNER_ASSERTION_REPLAY" };
          sql.exec(
            "INSERT INTO orchestrator_owner_consumed_assertions (jti, assertion_hash, repository_id, actor_id, task_id, operation, delivery_id, comment_id, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            verified.jti, assertionHash, context.repositoryId, context.actorId, command.taskId,
            command.operation, context.deliveryId, context.commentId, verified.exp, Math.floor(now / 1000),
          );
          const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
          sql.exec(
            "INSERT INTO orchestrator_github_webhook_deliveries (delivery_id, body_sha256, event_name, received_at, expires_at) VALUES (?, ?, 'issue_comment', ?, ?)",
            context.deliveryId, bodySha256, now, expiresAt,
          );
          if (!conflictReason) {
            sql.exec(
              "UPDATE orchestrator_tasks SET state = ?, version = ?, task_json = ?, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ? AND state = ?",
              resultingTask.state, resultingTask.version, serializeBounded(resultingTask, "task"),
              now, command.taskId, taskTenantId, taskProjectId, expectedVersion, expectedState,
            );
            const lease = sql.exec(
              "SELECT lease_generation FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
              command.taskId, taskTenantId, taskProjectId,
            ).toArray()[0];
            const nextGeneration = (lease?.lease_generation ?? 0) + 1;
            if (lease) {
              sql.exec(
                "UPDATE orchestrator_execution_leases SET worker_id = NULL, lease_generation = ?, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
                nextGeneration, now, command.taskId, taskTenantId, taskProjectId,
              );
            } else {
              sql.exec(
                "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id) VALUES (?, NULL, ?, 0, ?, ?, ?)",
                command.taskId, nextGeneration, now, taskTenantId, taskProjectId,
              );
            }
            syncClaimCandidateInTransaction(sql, command.taskId);
            if (command.operation === "release") {
              const releaseEventId = "owner-release-" + command.eventId;
              const releasePayload = {
                taskId: command.taskId,
                version: resultingTask.version,
                from: currentTask.state,
                to: resultingTask.state,
                ownerCommandId: command.eventId,
                ownerCommentId: context.commentId,
              };
              const queued = enqueueOutboxInTransaction(sql, {
                eventId: releaseEventId,
                idempotencyKey: tenantProjectIdempotencyKey(taskTenantId, taskProjectId, releaseEventId),
                tenantId: taskTenantId,
                projectId: taskProjectId,
                taskId: command.taskId,
                eventType: "task.transitioned",
                payloadJson: serializeBounded(releasePayload, "Owner release outbox payload"),
                now,
              });
              if (queued.conflict || !queued.event) {
                throw new Error("Owner release outbox enqueue failed.");
              }
            }
            if (command.operation === "cancel" || command.operation === "quarantine") {
              const reasonCode = command.operation === "cancel" ? "OWNER_CANCELLED" : "OWNER_QUARANTINED";
              sql.exec(
                "UPDATE orchestrator_outbox_events SET retry_state = 'DEAD_LETTER', last_error_code = ?, dead_lettered_at = ?, lease_worker_id = NULL, lease_generation = lease_generation + 1, lease_until = 0, updated_at = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND status IN ('PENDING','IN_PROGRESS') AND retry_state != 'DEAD_LETTER'",
                reasonCode, now, now, command.taskId, taskTenantId, taskProjectId,
              );
            }
          }
          sql.exec(
            "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, 'owner', ?, ?, ?, ?, ?, ?, ?)",
            auditEventId, command.taskId, context.actorId, auditType, detailsJson, previousHash, eventHash, now,
            taskTenantId, taskProjectId,
          );
          const storedResult = serializeBounded(successResult, "Owner command result");
          sql.exec(
            "INSERT INTO orchestrator_owner_command_receipts (delivery_id, comment_id, body_sha256, command_hash, assertion_jti, task_id, operation, repository, issue_number, comment_created_at, result_json, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            context.deliveryId, context.commentId, bodySha256, context.commandHash, verified.jti,
            command.taskId, command.operation, provenance.repository, provenance.issueNumber,
            provenance.commentCreatedAt, storedResult, now, taskTenantId, taskProjectId,
          );
          return { replay: false, result: successResult };
        });
        if (transactionResult.clockRollback) return { applied: false, reason: "LEDGER_CLOCK_ROLLBACK" };
        if (transactionResult.retry) {
          if (Number.isSafeInteger(transactionResult.now)) now = transactionResult.now;
          continue;
        }
        if (transactionResult.conflict) return { applied: false, conflict: true, reason: transactionResult.reason };
        return { ...transactionResult.result, ...(transactionResult.replay ? { replay: true } : {}) };
      }
      return { applied: false, reason: "AUDIT_CHAIN_CONTENTION" };
    } catch (error) {
      if (error?.code === "OWNER_ASSERTION_REJECTED") {
        return { applied: false, reason: "OWNER_ASSERTION_REJECTED" };
      }
      if (["INVALID_INPUT", "RECORD_TOO_LARGE"].includes(error?.code)) {
        return { applied: false, reason: "INVALID_OWNER_COMMAND" };
      }
      // Durable Object storage errors roll back transactionSync. Return only a
      // bounded failure code; never expose SQL details or stack traces to callers.
      return { applied: false, reason: "LEDGER_TRANSACTION_FAILED" };
    }
  }

  auditFromRow(row) {
    if (!row) return null;
    return {
      eventId: row.event_id,
      taskId: row.task_id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      actorId: row.actor_id,
      actorRole: row.actor_role,
      eventType: row.event_type,
      details: parseJson(row.details_json, "audit details"),
      previousHash: row.previous_hash,
      eventHash: row.event_hash,
      createdAt: row.created_at,
    };
  }

  async appendAuditEvent({ eventId, taskId, tenantId, projectId, actor, workerId, workerAssertion, eventType, details, now }) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { appended: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(eventId, "eventId");
    identifier(taskId, "taskId");
    if (typeof workerId !== "string" || workerId.length === 0) {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    identifier(workerId, "workerId");
    identifier(eventType, "eventType");
    timestamp(now);
    const verifiedAssertion = await verifyOrchestratorTaskAssertion(this.env, workerAssertion, "appendAuditEvent", {
      tenantId, projectId, taskId, actorId: workerId, now,
    });
    if (!verifiedAssertion || !actor || typeof actor !== "object" ||
        actor.id !== verifiedAssertion.actorId || actor.role !== "agent") {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    const actorId = verifiedAssertion.actorId;
    const actorRole = actor.role;
    let detailsJson;
    let detailsRejectionReason = null;
    try {
      detailsJson = serializeBounded(details, "audit details");
    } catch (error) {
      detailsRejectionReason = typeof error?.code === "string" ? error.code : "INVALID_AUDIT_DETAILS";
    }
    const sql = this.ctx.storage.sql;
    if (detailsRejectionReason) {
      const consumed = this.ctx.storage.transactionSync(() => consumeWorkerAssertion(sql, verifiedAssertion, now));
      if (!consumed) return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
      return { appended: false, reason: detailsRejectionReason };
    }
    if (!sql.exec(
      "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0]) {
      return { appended: false, reason: "TASK_NOT_FOUND" };
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = sql.exec(
        "SELECT * FROM orchestrator_audit_events WHERE event_id = ? AND tenant_id = ? AND project_id = ?",
        eventId, tenantId, projectId,
      ).toArray()[0];
      if (existing) {
        const consumed = this.ctx.storage.transactionSync(() => consumeWorkerAssertion(sql, verifiedAssertion, now));
        if (!consumed) return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
        if (existing.task_id === taskId && existing.actor_id === actorId &&
            existing.actor_role === actorRole && existing.event_type === eventType &&
            existing.details_json === detailsJson && existing.created_at === now) {
          return { appended: false, replay: true, event: this.auditFromRow(existing) };
        }
        return { appended: false, conflict: true, reason: "EVENT_ID_CONFLICT" };
      }
      const previous = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", tenantId, projectId).toArray()[0];
      const previousHash = previous?.event_hash ?? null;
      const eventHash = await sha256Canonical({
        eventId, taskId, actorId, actorRole, eventType, details: JSON.parse(detailsJson), occurredAt: now, previousHash,
      });
      const inserted = this.ctx.storage.transactionSync(() => {
        const latest = sql.exec("SELECT event_hash FROM orchestrator_audit_events WHERE tenant_id = ? AND project_id = ? ORDER BY sequence DESC LIMIT 1", tenantId, projectId).toArray()[0];
        if ((latest?.event_hash ?? null) !== previousHash) return "retry";
        // event_id remains globally unique for backward compatibility. Keep
        // the collision response opaque and deterministic across tenant scopes.
        const duplicate = sql.exec(
          "SELECT event_id FROM orchestrator_audit_events WHERE event_id = ?",
          eventId,
        ).toArray()[0];
        if (duplicate) return "conflict";
        if (!consumeWorkerAssertion(sql, verifiedAssertion, now)) return "replay";
        sql.exec(
          "INSERT INTO orchestrator_audit_events (event_id, task_id, actor_id, actor_role, event_type, details_json, previous_hash, event_hash, created_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          eventId, taskId, actorId, actorRole, eventType, detailsJson, previousHash, eventHash, now, tenantId, projectId,
        );
        return "inserted";
      });
      if (inserted === "replay") return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
      if (inserted === "conflict") return { appended: false, conflict: true, reason: "EVENT_ID_CONFLICT" };
      if (inserted === "retry") continue;
      return { appended: true, event: {
        eventId, taskId, actorId, actorRole, eventType, details: JSON.parse(detailsJson),
        previousHash, eventHash, createdAt: now,
      } };
    }
    throw fail("Audit chain changed too frequently; retry the append.", "AUDIT_CHAIN_CONTENTION");
  }
}
