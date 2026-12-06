import { DurableObject } from "cloudflare:workers";
import { transitionTask as transitionTaskCore, TASK_STATES, isTerminalTaskState } from "./orchestrator-core.js";
import { assertAgentRoundLimit } from "./orchestrator-protocol.js";
import { canonicalJson, sha256Canonical, validateMessageEnvelope } from "./orchestrator-protocol.js";
import { createAgentWorkerAssertion, verifyWorkerAssertion } from "./orchestrator-worker-identity.js";
import { createTenantDirectoryAdapters } from "./identity/tenant-directory-adapter.js";
import { verifyExecutionStartPermit } from "./orchestrator-execution-permit.js";
import { isReconciliationEvidenceTimeValidAt, verifyReconciliationEvidence } from "./orchestrator-reconciliation-evidence.js";
import { verifyOwnerAssertion } from "./orchestrator-owner-assertion.js";
import { admissionTextDigest, decodeTaskAdmissionGrantClaims, normalizeTaskForAdmission, taskAdmissionDigest, taskAdmissionGrantDigest, taskAdmissionRequestDigest, taskAdmissionKeysetFingerprint, verifyTaskAdmissionGrant } from "./orchestrator-admission.js";

const SHA256 = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MAX_RECORD_BYTES = 32_768;
const MAX_LEASE_MS = 86_400_000;
const MAX_OUTBOX_ATTEMPTS = 8;
const LEDGER_CLOCK_BACKWARD_TOLERANCE_MS = 5_000;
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

function recordExecutionStartFenceInTransaction(sql, {
  startReservationId,
  requestDigest,
  taskId,
  tenantId,
  projectId,
  claimOperationId,
  leaseGeneration,
  preflightTaskVersion,
  observedTaskVersion,
  preflightLeaseGeneration,
  observedLeaseGeneration,
  reason,
  createdAt,
}) {
  sql.exec(
    "INSERT INTO orchestrator_execution_start_fence_events (" +
      "start_reservation_id, request_digest, task_id, tenant_id, project_id, claim_operation_id, " +
      "lease_generation, preflight_task_version, observed_task_version, " +
      "preflight_lease_generation, observed_lease_generation, reason, created_at" +
    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    startReservationId,
    requestDigest,
    taskId,
    tenantId,
    projectId,
    claimOperationId,
    leaseGeneration,
    preflightTaskVersion,
    observedTaskVersion,
    preflightLeaseGeneration,
    observedLeaseGeneration,
    reason,
    createdAt,
  );
}

function fencePreparedExecutionStartAttemptInTransaction(sql, attempt, {
  observedTaskRow,
  observedLease,
  reason,
  nowMs,
}) {
  recordExecutionStartFenceInTransaction(sql, {
    startReservationId: attempt.start_reservation_id,
    requestDigest: attempt.request_digest,
    taskId: attempt.task_id,
    tenantId: attempt.tenant_id,
    projectId: attempt.project_id,
    claimOperationId: attempt.claim_operation_id,
    leaseGeneration: attempt.lease_generation,
    preflightTaskVersion: attempt.preflight_task_version,
    observedTaskVersion: observedTaskRow?.version ?? null,
    preflightLeaseGeneration: attempt.preflight_lease_generation,
    observedLeaseGeneration: observedLease?.lease_generation ?? 0,
    reason,
    createdAt: nowMs,
  });
  sql.exec(
    "UPDATE orchestrator_execution_start_attempts SET status = 'FENCED', fence_reason = ?, updated_at = ? " +
      "WHERE start_reservation_id = ? AND status = 'PREPARED'",
    reason, nowMs, attempt.start_reservation_id,
  );
  const updated = sql.exec(
    "SELECT status, fence_reason FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
    attempt.start_reservation_id,
  ).toArray()[0];
  if (!updated || updated.status !== "FENCED" || updated.fence_reason !== reason) {
    throw fail("Execution-start attempt fence did not commit its terminal state.", "LEDGER_SCHEMA_CORRUPT");
  }
}

function transitionExecutionStartAttemptInTransaction(sql, startReservationId, status, nowMs) {
  if (!["COMMITTED", "REJECTED"].includes(status)) {
    throw new TypeError("Unsupported execution-start attempt terminal state.");
  }
  sql.exec(
    "UPDATE orchestrator_execution_start_attempts SET status = ?, updated_at = ? " +
      "WHERE start_reservation_id = ? AND status = 'PREPARED'",
    status, nowMs, startReservationId,
  );
  const updated = sql.exec(
    "SELECT status FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
    startReservationId,
  ).toArray()[0];
  if (!updated || updated.status !== status) {
    throw fail("Execution-start attempt transition did not commit.", "LEDGER_SCHEMA_CORRUPT");
  }
}

function taskFromRow(row) {
  return row ? parseJson(row.task_json, "task") : null;
}

function taskAdmissionIntegrityFromSql(sql, row, scope) {
  if (!row) return { valid: false, task: null, admissionReceipt: null, receiptCount: 0 };
  const receiptRows = sql.exec(
    "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
    scope.taskId, scope.tenantId, scope.projectId,
  ).toArray();
  return {
    ...taskAdmissionIntegrityFromRows(row, receiptRows, scope),
    receiptCount: receiptRows.length,
  };
}

function taskAdmissionIntegrityFromRows(row, receiptRows, { taskId, tenantId, projectId }) {
  if (!row || !Array.isArray(receiptRows) || receiptRows.length !== 1) {
    return { valid: false, task: null, admissionReceipt: null };
  }
  try {
    const task = taskFromRow(row);
    const admissionReceipt = taskAdmissionReceiptFromRow(receiptRows[0]);
    const snapshotJson = receiptRows[0].task_snapshot_json;
    if (typeof snapshotJson !== "string" || snapshotJson.length === 0) {
      return { valid: false, task: null, admissionReceipt: null };
    }
    const admittedTask = parseJson(snapshotJson, "admitted task snapshot");
    // Older Task rows may omit agentRound; the pre-v23 semantic default is zero.
    // Only an absent property receives the pre-v23 default; explicit null is malformed.
    const hasTaskAgentRound = task && typeof task === "object" &&
      Object.prototype.hasOwnProperty.call(task, "agentRound");
    const taskAgentRound = hasTaskAgentRound ? task.agentRound : 0;
    const immutableTaskProjection = value => {
      const projection = { ...value };
      for (const key of ["state", "version", "updatedAt", "agentRound", "lastTransition", "lastAgentRound"]) {
        delete projection[key];
      }
      return projection;
    };
    const validTask = task && typeof task === "object" && !Array.isArray(task) &&
      Object.getPrototypeOf(task) === Object.prototype &&
      admittedTask && typeof admittedTask === "object" && !Array.isArray(admittedTask) &&
      Object.getPrototypeOf(admittedTask) === Object.prototype &&
      task.taskId === taskId && task.tenantId === tenantId && task.projectId === projectId &&
      task.state === row.state && task.version === row.version &&
      task.createdAt === row.created_at && task.updatedAt === row.updated_at &&
      Number.isSafeInteger(row.agent_round) && row.agent_round >= 0 && row.agent_round <= 4 &&
      Number.isSafeInteger(taskAgentRound) && taskAgentRound >= 0 && taskAgentRound <= 4 &&
      taskAgentRound === row.agent_round &&
      canonicalJson(immutableTaskProjection(task)) === canonicalJson(immutableTaskProjection(admittedTask));
    const validReceipt = admissionReceipt.taskId === taskId &&
      admissionReceipt.tenantId === tenantId && admissionReceipt.projectId === projectId &&
      typeof row.input_hash === "string" && SHA256.test(row.input_hash) &&
      row.input_hash === admissionReceipt.inputHash &&
      admissionReceipt.action.length > 0 &&
      SHA256.test(admissionReceipt.resourceDigest) &&
      SHA256.test(admissionReceipt.taskDigest) &&
      IDENTIFIER.test(admissionReceipt.principalId) &&
      IDENTIFIER.test(admissionReceipt.admissionId) &&
      IDENTIFIER.test(admissionReceipt.jti) &&
      IDENTIFIER.test(admissionReceipt.membershipId) &&
      Number.isSafeInteger(admissionReceipt.membershipVersion) && admissionReceipt.membershipVersion >= 1 &&
      Number.isSafeInteger(admissionReceipt.policyScopeEpoch) && admissionReceipt.policyScopeEpoch >= 0 &&
      Number.isSafeInteger(admissionReceipt.policyRuleVersion) && admissionReceipt.policyRuleVersion >= 1 &&
      IDENTIFIER.test(admissionReceipt.policyDecisionId) &&
      (admissionReceipt.policyRuleResourceDigest === "*" || SHA256.test(admissionReceipt.policyRuleResourceDigest));
    return {
      valid: Boolean(validTask && validReceipt),
      task: validTask ? task : null,
      admissionReceipt: validReceipt ? admissionReceipt : null,
    };
  } catch {
    return { valid: false, task: null, admissionReceipt: null };
  }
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
      AND task.state IN ('SCHEDULED','RUNNING')
      AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM orchestrator_task_admission_receipts AS admission
        WHERE admission.task_id = task.task_id
          AND admission.tenant_id = task.tenant_id
          AND admission.project_id = task.project_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestrator_execution_leases AS lease
        WHERE lease.task_id = task.task_id
           AND lease.tenant_id = task.tenant_id
           AND lease.project_id = task.project_id
           AND (lease.worker_id IS NOT NULL OR lease.lease_until != 0)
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

function persistAdmissionKeysetState(sql, version, fingerprint, updatedAt) {
  sql.exec(
    "INSERT INTO orchestrator_admission_keyset_state (singleton, version, fingerprint, updated_at) " +
      "VALUES (1, ?, ?, ?) ON CONFLICT(singleton) DO UPDATE SET " +
      "version = excluded.version, fingerprint = excluded.fingerprint, " +
      "updated_at = MAX(orchestrator_admission_keyset_state.updated_at, excluded.updated_at) " +
      "WHERE excluded.version > orchestrator_admission_keyset_state.version",
    version, fingerprint, updatedAt,
  );
}

function hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId }) {
  return Boolean(sql.exec(
    "SELECT 1 FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ? LIMIT 1",
    taskId, tenantId, projectId,
  ).toArray()[0]);
}
function taskAdmissionReceiptFromRow(row) {
  if (!row) return null;
  return {
    admissionId: row.admission_id,
    jti: row.jti,
    taskId: row.task_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    principalId: row.principal_id,
    action: row.action ?? "",
    resourceDigest: row.resource_digest ?? "",
    taskDigest: row.task_digest,
    idempotencyKeyDigest: row.idempotency_key_digest,
    inputHash: row.input_hash,
    membershipId: row.membership_id,
    membershipVersion: row.membership_version,
    policyScopeEpoch: row.policy_scope_epoch,
    policyRuleVersion: row.policy_rule_version,
    policyRuleResourceDigest: row.policy_rule_resource_digest,
    policyDecisionId: row.policy_decision_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    keyId: row.key_id,
    grantDigest: row.grant_digest,
    signerKeysetVersion: row.signer_keyset_version ?? null,
    createdAt: row.created_at,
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
  if (!hasTaskAdmissionReceipt(sql, input)) {
    return { enqueued: false, reason: "TASK_ADMISSION_REQUIRED" };
  }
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
    // Schema v15: persist an immutable, one-time Admission Receipt before a
    // Task can enter the claimable projection. Legacy Tasks are not backfilled:
    // they remain unadmitted until an explicit, independently authorized migration.
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_task_admission_receipts (
          admission_id TEXT PRIMARY KEY,
          jti TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL UNIQUE REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT,
          tenant_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          action TEXT NOT NULL DEFAULT '' CHECK(action = '' OR length(action) BETWEEN 1 AND 128),
          resource_digest TEXT NOT NULL DEFAULT '' CHECK(resource_digest = '' OR (length(resource_digest) = 64 AND resource_digest NOT GLOB '*[^0-9a-f]*')),
          task_digest TEXT NOT NULL CHECK(length(task_digest) = 64 AND task_digest NOT GLOB '*[^0-9a-f]*'),
          idempotency_key_digest TEXT NOT NULL CHECK(length(idempotency_key_digest) = 64 AND idempotency_key_digest NOT GLOB '*[^0-9a-f]*'),
          input_hash TEXT NOT NULL CHECK(length(input_hash) = 64 AND input_hash NOT GLOB '*[^0-9a-f]*'),
          membership_id TEXT NOT NULL,
          membership_version INTEGER NOT NULL CHECK(membership_version > 0),
          policy_scope_epoch INTEGER NOT NULL CHECK(policy_scope_epoch >= 0),
          policy_rule_version INTEGER NOT NULL CHECK(policy_rule_version > 0),
          policy_rule_resource_digest TEXT NOT NULL,
          policy_decision_id TEXT NOT NULL,
          issued_at INTEGER NOT NULL CHECK(issued_at > 0),
          expires_at INTEGER NOT NULL CHECK(expires_at > issued_at),
          key_id TEXT NOT NULL,
          grant_digest TEXT NOT NULL CHECK(length(grant_digest) = 64 AND grant_digest NOT GLOB '*[^0-9a-f]*'),
          created_at INTEGER NOT NULL,
          UNIQUE(tenant_id, project_id, idempotency_key_digest)
        )
      `);
      sql.exec("CREATE INDEX IF NOT EXISTS orchestrator_task_admission_receipts_by_scope ON orchestrator_task_admission_receipts(tenant_id, project_id, task_id)");
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_task_admission_receipts_no_update
        BEFORE UPDATE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS orchestrator_task_admission_receipts_no_delete
        BEFORE DELETE ON orchestrator_task_admission_receipts
        BEGIN SELECT RAISE(ABORT, 'TASK_ADMISSION_RECEIPT_IMMUTABLE'); END
      `);
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 15",
      ).toArray()[0];
      if (applied) return;

      // The quarantine below is a one-time migration effect, not a recurring
      // repair loop. All runtime entry points independently fail closed for
      // Tasks without an Admission Receipt after this marker is committed.
      // Legacy Tasks without an Admission Receipt are quarantined from the
      // claim index. No synthetic Receipt is created during this migration.
      sql.exec(`
        DELETE FROM orchestrator_claim_candidates
        WHERE NOT EXISTS (
          SELECT 1 FROM orchestrator_task_admission_receipts AS admission
          WHERE admission.task_id = orchestrator_claim_candidates.task_id
            AND admission.tenant_id = orchestrator_claim_candidates.tenant_id
            AND admission.project_id = orchestrator_claim_candidates.project_id
        )
      `);
      // Old in-flight/pending delivery attempts without an Admission Receipt
      // are quarantined. Incrementing the generation fences any late Publisher
      // acknowledgement from before this migration.
      const admissionMigrationNow = Date.now();
      // Invalidate every pre-Admission execution Lease. A late worker's
      // generation cannot renew, release, or transition after this boundary.
      sql.exec(`
        UPDATE orchestrator_execution_leases
        SET worker_id = NULL,
            lease_generation = lease_generation + 1,
            lease_until = 0,
            updated_at = ?
        WHERE (worker_id IS NOT NULL OR lease_until != 0)
          AND NOT EXISTS (
            SELECT 1 FROM orchestrator_task_admission_receipts AS admission
            WHERE admission.task_id = orchestrator_execution_leases.task_id
              AND admission.tenant_id = orchestrator_execution_leases.tenant_id
              AND admission.project_id = orchestrator_execution_leases.project_id
          )
      `, admissionMigrationNow);
      sql.exec(`
        UPDATE orchestrator_outbox_events
        SET status = 'PENDING',
            retry_state = 'DEAD_LETTER',
            last_error_code = 'TASK_ADMISSION_REQUIRED',
            dead_lettered_at = COALESCE(dead_lettered_at, ?),
            lease_worker_id = NULL,
            lease_generation = lease_generation + 1,
            lease_until = 0,
            updated_at = ?
        WHERE retry_state != 'DEAD_LETTER'
          AND NOT EXISTS (
            SELECT 1 FROM orchestrator_task_admission_receipts AS admission
            WHERE admission.task_id = orchestrator_outbox_events.task_id
              AND admission.tenant_id = orchestrator_outbox_events.tenant_id
              AND admission.project_id = orchestrator_outbox_events.project_id
          )
      `, admissionMigrationNow, admissionMigrationNow);
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (15, ?, ?)",
        Date.now(),
        "Require an immutable TenantDirectory-signed Admission Receipt for every newly created Task; atomically persist Task, Receipt and admission Outbox event",
      );
    });

    // Schema v16: persist the authorization action and resource digest captured
    // by the Admission Grant. Legacy v15 rows remain empty and non-executable.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 16",
      ).toArray()[0];
      if (applied) return;
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
          .toArray().map(row => row.name),
      );
      if (!columns.has("action")) {
        sql.exec("ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN action TEXT NOT NULL DEFAULT '' CHECK(action = '' OR length(action) BETWEEN 1 AND 128)");
      }
      if (!columns.has("resource_digest")) {
        sql.exec("ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN resource_digest TEXT NOT NULL DEFAULT '' CHECK(resource_digest = '' OR (length(resource_digest) = 64 AND resource_digest NOT GLOB '*[^0-9a-f]*'))");
      }
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (16, ?, ?)",
        Date.now(),
        "Bind Admission Receipts to the exact authorized action and resource digest; preserve legacy rows as unscoped",
      );
    });


    // Schema v17: bind each committed Lease generation to one immutable,
    // tenant-scoped Start Reservation and its one-time Ed25519 Permit JTI.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 17",
      ).toArray()[0];
      const leaseColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_execution_leases)").toArray().map(row => row.name),
      );
      if (!leaseColumns.has("start_reservation_id")) {
        sql.exec("ALTER TABLE orchestrator_execution_leases ADD COLUMN start_reservation_id TEXT");
      }
      if (!leaseColumns.has("execution_permit_jti")) {
        sql.exec("ALTER TABLE orchestrator_execution_leases ADD COLUMN execution_permit_jti TEXT");
      }
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orchestrator_execution_start_receipts (" +
        "start_reservation_id TEXT PRIMARY KEY, permit_jti TEXT NOT NULL UNIQUE, " +
        "task_id TEXT NOT NULL REFERENCES orchestrator_tasks(task_id) ON DELETE RESTRICT, " +
        "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, executor_id TEXT NOT NULL, " +
        "lease_generation INTEGER NOT NULL CHECK(lease_generation > 0), " +
        "request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
        "permit_digest TEXT NOT NULL CHECK(length(permit_digest) = 64 AND permit_digest NOT GLOB '*[^0-9a-f]*'), " +
        "issued_at INTEGER NOT NULL CHECK(issued_at > 0), " +
        "expires_at INTEGER NOT NULL CHECK(expires_at > issued_at), " +
        "consumed_at INTEGER NOT NULL CHECK(consumed_at > 0), " +
        "UNIQUE(task_id, tenant_id, project_id, lease_generation))"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_start_receipts_by_scope " +
        "ON orchestrator_execution_start_receipts(tenant_id, project_id, task_id, lease_generation)"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_receipts_no_update " +
        "BEFORE UPDATE ON orchestrator_execution_start_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_RECEIPT_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_receipts_no_delete " +
        "BEFORE DELETE ON orchestrator_execution_start_receipts " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_RECEIPT_IMMUTABLE'); END"
      );
      if (!applied) {
        // A pre-v17 active Lease has no cryptographically bound Directory
        // reservation. Fence it exactly once at the migration boundary so an
        // old Worker cannot renew or release it after Start Permits become
        // mandatory. Do not synthesize receipts or authorization metadata.
        const unsafeLegacyLease = sql.exec(
          "SELECT task_id FROM orchestrator_execution_leases AS lease " +
          "WHERE (lease.worker_id IS NOT NULL OR lease.lease_until <> 0 OR " +
          "lease.start_reservation_id IS NOT NULL OR lease.execution_permit_jti IS NOT NULL) " +
          "AND NOT EXISTS (" +
            "SELECT 1 FROM orchestrator_execution_start_receipts AS receipt " +
            "WHERE receipt.task_id = lease.task_id " +
            "AND receipt.tenant_id = lease.tenant_id AND receipt.project_id = lease.project_id " +
            "AND receipt.lease_generation = lease.lease_generation " +
            "AND receipt.start_reservation_id = lease.start_reservation_id " +
            "AND receipt.permit_jti = lease.execution_permit_jti" +
          ") AND lease.lease_generation >= 9007199254740991 LIMIT 1"
        ).toArray()[0];
        if (unsafeLegacyLease) {
          throw fail(
            "Schema v17 cannot safely fence a legacy Lease generation outside the supported integer range.",
            "LEDGER_SCHEMA_CORRUPT",
          );
        }
        const fenceAt = Date.now();
        sql.exec(
          "UPDATE orchestrator_execution_leases AS lease " +
          "SET worker_id = NULL, lease_generation = lease_generation + 1, " +
          "lease_until = 0, updated_at = ?, start_reservation_id = NULL, execution_permit_jti = NULL " +
          "WHERE (lease.worker_id IS NOT NULL OR lease.lease_until <> 0 OR " +
          "lease.start_reservation_id IS NOT NULL OR lease.execution_permit_jti IS NOT NULL) " +
          "AND NOT EXISTS (" +
            "SELECT 1 FROM orchestrator_execution_start_receipts AS receipt " +
            "WHERE receipt.task_id = lease.task_id " +
            "AND receipt.tenant_id = lease.tenant_id AND receipt.project_id = lease.project_id " +
            "AND receipt.lease_generation = lease.lease_generation " +
            "AND receipt.start_reservation_id = lease.start_reservation_id " +
            "AND receipt.permit_jti = lease.execution_permit_jti" +
          ")",
          fenceAt,
        );
        const remainingUnboundLease = sql.exec(
          "SELECT task_id FROM orchestrator_execution_leases AS lease " +
          "WHERE (lease.worker_id IS NOT NULL OR lease.lease_until <> 0) " +
          "AND NOT EXISTS (" +
            "SELECT 1 FROM orchestrator_execution_start_receipts AS receipt " +
            "WHERE receipt.task_id = lease.task_id " +
            "AND receipt.tenant_id = lease.tenant_id AND receipt.project_id = lease.project_id " +
            "AND receipt.lease_generation = lease.lease_generation " +
            "AND receipt.start_reservation_id = lease.start_reservation_id " +
            "AND receipt.permit_jti = lease.execution_permit_jti" +
          ") LIMIT 1"
        ).toArray()[0];
        if (remainingUnboundLease) {
          throw fail("Schema v17 left an active Lease without a committed Start Permit receipt.", "LEDGER_SCHEMA_CORRUPT");
        }
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (17, ?, ?)",
          fenceAt,
          "Bind new Lease generations to immutable Start Permit receipts; fence pre-v17 active Leases once and preserve legacy rows without fabricated authorization",
        );
      }
    });

    const executionStartSchema = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_execution_start_receipts'"
    ).toArray();
    const executionStartTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
      "'orchestrator_execution_start_receipts_no_update','orchestrator_execution_start_receipts_no_delete')"
    ).toArray();
    const executionLeaseColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_execution_leases)").toArray().map(row => row.name),
    );
    if (executionStartSchema.length !== 1 || executionStartTriggers.length !== 2 ||
        !executionLeaseColumns.has("start_reservation_id") ||
        !executionLeaseColumns.has("execution_permit_jti")) {
      throw fail("Schema version 17 requires immutable execution-start receipts and Lease permit bindings.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v18 adds a durable idempotency identity for each logical claim.
    // Existing v17 receipts remain NULL; no historical operation ID is guessed.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 18",
      ).toArray()[0];
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_execution_start_receipts)")
          .toArray().map(row => row.name),
      );
      if (!columns.has("claim_operation_id")) {
        sql.exec("ALTER TABLE orchestrator_execution_start_receipts ADD COLUMN claim_operation_id TEXT");
      }
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_execution_start_claim_operation_unique " +
        "ON orchestrator_execution_start_receipts(tenant_id, project_id, claim_operation_id) " +
        "WHERE claim_operation_id IS NOT NULL",
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (18, ?, ?)",
          Date.now(),
          "Bind immutable Start Permit receipts to a caller-signed logical Claim Operation ID; preserve legacy rows as NULL",
        );
      }
    });
    const claimOperationColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_execution_start_receipts)")
        .toArray().map(row => row.name),
    );
    const claimOperationIndex = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='orchestrator_execution_start_claim_operation_unique'",
    ).toArray();
    if (!claimOperationColumns.has("claim_operation_id") || claimOperationIndex.length !== 1) {
      throw fail("Schema version 18 requires the unique claim-operation receipt index.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v19 records every Directory reservation that Ledger cannot
    // finalize because the Task, Admission Receipt, or Lease snapshot changed.
    // These append-only fences burn the reserved generation without deleting
    // or mutating the immutable TenantDirectory reservation.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 19",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orchestrator_execution_start_fence_events (" +
          "start_reservation_id TEXT PRIMARY KEY, " +
          "request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
          "task_id TEXT NOT NULL, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, claim_operation_id TEXT NOT NULL, " +
          "lease_generation INTEGER NOT NULL CHECK(lease_generation > 0), " +
          "preflight_task_version INTEGER NOT NULL CHECK(preflight_task_version > 0), " +
          "observed_task_version INTEGER, " +
          "preflight_lease_generation INTEGER NOT NULL CHECK(preflight_lease_generation >= 0), " +
          "observed_lease_generation INTEGER, " +
          "reason TEXT NOT NULL CHECK(reason IN ('TASK_SNAPSHOT_CHANGED','ADMISSION_RECEIPT_CHANGED','LEASE_SNAPSHOT_CHANGED','LEASE_GENERATION_CHANGED')), " +
          "created_at INTEGER NOT NULL CHECK(created_at > 0), " +
          "UNIQUE(tenant_id, project_id, task_id, lease_generation))"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_start_fences_by_task " +
        "ON orchestrator_execution_start_fence_events(tenant_id, project_id, task_id, lease_generation)"
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_execution_start_fences_by_operation " +
        "ON orchestrator_execution_start_fence_events(tenant_id, project_id, claim_operation_id)"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_fences_no_update " +
        "BEFORE UPDATE ON orchestrator_execution_start_fence_events " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_FENCE_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_fences_no_delete " +
        "BEFORE DELETE ON orchestrator_execution_start_fence_events " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_FENCE_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (19, ?, ?)",
          Date.now(),
          "Persist append-only Ledger fences for stale immutable Directory Start Reservations and advance future Lease generations without mutating Directory history",
        );
      }
    });
    const fenceTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_execution_start_fence_events'",
    ).toArray();
    const fenceTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_execution_start_fences_no_update','orchestrator_execution_start_fences_no_delete')",
    ).toArray();
    if (fenceTable.length !== 1 || fenceTriggers.length !== 2) {
      throw fail("Schema version 19 requires append-only execution-start fence events.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v20 persists the Ledger's claim intent before the Directory RPC.
    // A prepared intent survives DO eviction; stale intents are terminally
    // fenced so a late Phase-C response can never commit an obsolete Lease.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 20",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orchestrator_execution_start_attempts (" +
          "start_reservation_id TEXT PRIMARY KEY, " +
          "request_digest TEXT NOT NULL CHECK(length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'), " +
          "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, " +
          "claim_operation_id TEXT NOT NULL, executor_id TEXT NOT NULL, " +
          "lease_generation INTEGER NOT NULL CHECK(lease_generation > 0), " +
          "task_digest TEXT NOT NULL CHECK(length(task_digest) = 64 AND task_digest NOT GLOB '*[^0-9a-f]*'), " +
          "admission_receipt_digest TEXT NOT NULL CHECK(length(admission_receipt_digest) = 64 AND admission_receipt_digest NOT GLOB '*[^0-9a-f]*'), " +
          "lease_digest TEXT NOT NULL CHECK(length(lease_digest) = 64 AND lease_digest NOT GLOB '*[^0-9a-f]*'), " +
          "preflight_task_version INTEGER NOT NULL CHECK(preflight_task_version > 0), " +
          "preflight_task_state TEXT NOT NULL CHECK(preflight_task_state IN ('SCHEDULED','RUNNING','VERIFYING')), " +
          "preflight_task_updated_at INTEGER NOT NULL CHECK(preflight_task_updated_at > 0), " +
          "preflight_lease_generation INTEGER NOT NULL CHECK(preflight_lease_generation >= 0), " +
          "status TEXT NOT NULL CHECK(status IN ('PREPARED','COMMITTED','FENCED','REJECTED')), " +
          "fence_reason TEXT CHECK(fence_reason IS NULL OR fence_reason IN ('TASK_SNAPSHOT_CHANGED','ADMISSION_RECEIPT_CHANGED','LEASE_SNAPSHOT_CHANGED','LEASE_GENERATION_CHANGED')), " +
          "created_at INTEGER NOT NULL CHECK(created_at > 0), updated_at INTEGER NOT NULL CHECK(updated_at >= created_at), " +
          "UNIQUE(tenant_id, project_id, claim_operation_id))"
      );
      sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS orchestrator_execution_start_attempts_one_prepared_generation " +
          "ON orchestrator_execution_start_attempts(tenant_id, project_id, task_id, lease_generation) " +
          "WHERE status = 'PREPARED'"
      );
      sql.exec(
        "CREATE INDEX IF NOT EXISTS orchestrator_execution_start_attempts_by_task " +
          "ON orchestrator_execution_start_attempts(tenant_id, project_id, task_id, status, lease_generation)"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_attempts_transition_guard " +
        "BEFORE UPDATE ON orchestrator_execution_start_attempts " +
        "WHEN OLD.status <> 'PREPARED' OR NEW.status NOT IN ('COMMITTED','FENCED','REJECTED') OR " +
        "NEW.start_reservation_id IS NOT OLD.start_reservation_id OR NEW.request_digest IS NOT OLD.request_digest OR " +
        "NEW.tenant_id IS NOT OLD.tenant_id OR NEW.project_id IS NOT OLD.project_id OR NEW.task_id IS NOT OLD.task_id OR " +
        "NEW.claim_operation_id IS NOT OLD.claim_operation_id OR NEW.executor_id IS NOT OLD.executor_id OR " +
        "NEW.lease_generation IS NOT OLD.lease_generation OR NEW.task_digest IS NOT OLD.task_digest OR " +
        "NEW.admission_receipt_digest IS NOT OLD.admission_receipt_digest OR NEW.lease_digest IS NOT OLD.lease_digest OR " +
        "NEW.preflight_task_version IS NOT OLD.preflight_task_version OR NEW.preflight_task_state IS NOT OLD.preflight_task_state OR " +
        "NEW.preflight_task_updated_at IS NOT OLD.preflight_task_updated_at OR " +
        "NEW.preflight_lease_generation IS NOT OLD.preflight_lease_generation OR NEW.created_at IS NOT OLD.created_at OR " +
        "NEW.updated_at < OLD.updated_at OR " +
        "(NEW.status = 'FENCED' AND NEW.fence_reason IS NULL) OR " +
        "(NEW.status <> 'FENCED' AND NEW.fence_reason IS NOT NULL) " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_ATTEMPT_TRANSITION_INVALID'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_execution_start_attempts_no_delete " +
        "BEFORE DELETE ON orchestrator_execution_start_attempts " +
        "BEGIN SELECT RAISE(ABORT, 'EXECUTION_START_ATTEMPT_IMMUTABLE'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (20, ?, ?)",
          Date.now(),
          "Persist pre-Directory execution-start intent with one-way terminal transitions for eviction-safe reservation recovery",
        );
      }
    });
    const attemptTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_execution_start_attempts'",
    ).toArray();
    const attemptTriggers = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (" +
        "'orchestrator_execution_start_attempts_transition_guard','orchestrator_execution_start_attempts_no_delete')",
    ).toArray();
    const attemptIndexes = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='index' AND name IN (" +
        "'orchestrator_execution_start_attempts_one_prepared_generation'," +
        "'orchestrator_execution_start_attempts_by_task')",
    ).toArray();
    if (attemptTable.length !== 1 || attemptTriggers.length !== 2 || attemptIndexes.length !== 2) {
      throw fail("Schema version 20 requires durable execution-start attempts and one-way transition guards.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v21 persists the monotonic Ledger trust version for Platform
    // Admission signing keys and the exact version used by each immutable Receipt.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 21",
      ).toArray()[0];
      sql.exec(
        "CREATE TABLE IF NOT EXISTS orchestrator_admission_keyset_state (" +
          "singleton INTEGER PRIMARY KEY CHECK(singleton = 1), " +
          "version INTEGER NOT NULL CHECK(version > 0), " +
          "fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'), " +
          "updated_at INTEGER NOT NULL CHECK(updated_at > 0))"
      );
      const receiptColumns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)").toArray().map(row => row.name),
      );
      if (!receiptColumns.has("signer_keyset_version")) {
        sql.exec(
          "ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN signer_keyset_version INTEGER " +
            "CHECK(signer_keyset_version IS NULL OR signer_keyset_version > 0)",
        );
      }
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_state_no_delete " +
          "BEFORE DELETE ON orchestrator_admission_keyset_state " +
          "BEGIN SELECT RAISE(ABORT, 'ADMISSION_KEYSET_STATE_IMMUTABLE'); END"
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS orchestrator_admission_keyset_state_monotonic " +
          "BEFORE UPDATE ON orchestrator_admission_keyset_state " +
          "WHEN NEW.version < OLD.version OR " +
          "(NEW.version = OLD.version AND NEW.fingerprint <> OLD.fingerprint) " +
          "BEGIN SELECT RAISE(ABORT, 'ADMISSION_KEYSET_VERSION_ROLLBACK'); END"
      );
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (21, ?, ?)",
          Date.now(),
          "Persist monotonic Platform Admission key trust state and immutable signer keyset version in every new Admission Receipt",
        );
      }
    });
    const admissionKeysetTable = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='orchestrator_admission_keyset_state'",
    ).toArray();
    const admissionReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)").toArray().map(row => row.name),
    );
    if (admissionKeysetTable.length !== 1 || !admissionReceiptColumns.has("signer_keyset_version")) {
      throw fail("Schema version 21 requires monotonic admission keyset state and versioned Receipts.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v22: bind immutable Task fields to the original admitted snapshot.
    // v18 is already owned by the claim-operation receipt migration.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 22",
      ).toArray()[0];
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)")
          .toArray().map(row => row.name),
      );
      if (!columns.has("task_snapshot_json")) {
        sql.exec("ALTER TABLE orchestrator_task_admission_receipts ADD COLUMN task_snapshot_json TEXT");
      }
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (22, ?, ?)",
          Date.now(),
          "Bind Task immutable fields to the original admitted Task snapshot; legacy receipts without snapshots fail closed",
        );
      }
    });
    const admittedSnapshotColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)").toArray().map(row => row.name),
    );
    if (!admittedSnapshotColumns.has("task_snapshot_json")) {
      throw fail("Schema version 22 requires immutable Task admission snapshots.", "LEDGER_SCHEMA_CORRUPT");
    }

    // Schema v23: persist agentRound independently so the execution-round cap
    // cannot be bypassed by editing only the Task JSON projection.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 23",
      ).toArray()[0];
      const columns = new Set(
        sql.exec("PRAGMA table_info(orchestrator_tasks)").toArray().map(row => row.name),
      );
      if (!columns.has("agent_round")) {
        sql.exec("ALTER TABLE orchestrator_tasks ADD COLUMN agent_round INTEGER NOT NULL DEFAULT 0");
        sql.exec(
          "UPDATE orchestrator_tasks SET agent_round = CASE " +
          "WHEN json_type(task_json, '$.agentRound') = 'integer' " +
          "AND json_extract(task_json, '$.agentRound') BETWEEN 0 AND 4 " +
          "THEN json_extract(task_json, '$.agentRound') " +
          "WHEN json_type(task_json, '$.agentRound') IS NULL THEN 0 ELSE -1 END",
        );
      }
      if (!applied) {
        sql.exec(
          "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (23, ?, ?)",
          Date.now(),
          "Persist the bounded Task agentRound independently and fail closed on Task/index divergence",
        );
      }
    });
    const taskColumnsV23 = new Set(
      sql.exec("PRAGMA table_info(orchestrator_tasks)").toArray().map(row => row.name),
    );
    if (!taskColumnsV23.has("agent_round")) {
      throw fail("Schema version 23 requires an independent Task agent-round column.", "LEDGER_SCHEMA_CORRUPT");
    }
    // Schema v24: purge persisted Claim Candidates whose Tasks are no longer claimable.
    // The discovery query also filters state so stale rows cannot starve the queue
    // if they are introduced after this one-time migration.
    this.ctx.storage.transactionSync(() => {
      const applied = sql.exec(
        "SELECT version FROM orchestrator_schema_migrations WHERE version = 24",
      ).toArray()[0];
      if (applied) return;
      sql.exec(
        "DELETE FROM orchestrator_claim_candidates " +
        "WHERE NOT EXISTS (" +
          "SELECT 1 FROM orchestrator_tasks AS task " +
          "WHERE task.task_id = orchestrator_claim_candidates.task_id " +
          "AND task.tenant_id = orchestrator_claim_candidates.tenant_id " +
          "AND task.project_id = orchestrator_claim_candidates.project_id " +
          "AND task.state IN ('SCHEDULED','RUNNING') " +
          "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = orchestrator_claim_candidates.executor_id " +
          "AND EXISTS (SELECT 1 FROM orchestrator_task_admission_receipts AS admission " +
            "WHERE admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id) " +
          "AND NOT EXISTS (SELECT 1 FROM orchestrator_execution_leases AS lease " +
            "WHERE lease.task_id = task.task_id AND lease.tenant_id = task.tenant_id AND lease.project_id = task.project_id " +
            "AND (lease.worker_id IS NOT NULL OR lease.lease_until != 0))" +
        ")",
      );
      sql.exec(
        "INSERT INTO orchestrator_schema_migrations (version, applied_at, description) VALUES (24, ?, ?)",
        Date.now(),
        "Purge stale Claim Candidates outside state, assignment, and Lease eligibility",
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
      "orchestrator_task_admission_receipts",
      "orchestrator_admission_keyset_state",
      "orchestrator_audit_events",
      "orchestrator_owner_command_receipts",
      "orchestrator_ledger_clock",
      "orchestrator_execution_start_receipts",
      "orchestrator_execution_start_fence_events",
      "orchestrator_execution_start_attempts",
    ].every(name => tableNames.has(name));
    const admissionReceiptColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_task_admission_receipts)").toArray().map(row => row.name),
    );
    const taskColumns = new Set(
      sql.exec("PRAGMA table_info(orchestrator_tasks)").toArray().map(row => row.name),
    );
    const requiredColumnsOk = admissionReceiptColumns.has("task_snapshot_json") &&
      taskColumns.has("agent_round");
    return {
      ok: Number(result.ok) === 1 && requiredTablesOk && requiredColumnsOk,
      schemaVersion: 24,
      storage: {
        requiredTables: requiredTablesOk,
        requiredColumns: requiredColumnsOk,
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

  claimGitHubDelivery({ deliveryId, bodySha256, eventName, receivedAt, idempotencyKey, inputHash } = {}) {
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

    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
    return this.ctx.storage.transactionSync(() => {
      sql.exec(
        "DELETE FROM orchestrator_github_webhook_deliveries WHERE delivery_id IN (SELECT delivery_id FROM orchestrator_github_webhook_deliveries WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)",
        now,
      );
      sql.exec(
        "DELETE FROM orchestrator_github_business_idempotency WHERE idempotency_key IN (SELECT idempotency_key FROM orchestrator_github_business_idempotency WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)",
        now,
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

  async createTask({
    task, idempotencyKey, inputHash, now, workerId, workerAssertion, admissionGrant,
  } = {}) {
    if (!task || !hasTenantProjectScope(task.tenantId, task.projectId)) {
      return { created: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(idempotencyKey, "idempotencyKey");
    hash(inputHash, "inputHash");
    timestamp(now);

    // The historical Scheduler HMAC assertion alone is insufficient. Every
    // new Task requires a signed grant bound to the exact canonical request.
    if (typeof admissionGrant !== "string" || admissionGrant.length === 0) {
      return { created: false, reason: "TASK_ADMISSION_REQUIRED" };
    }
    if (workerId !== "orchestrator-scheduler") {
      return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    let normalizedTask;
    let taskJson;
    try {
      normalizedTask = normalizeTaskForAdmission(task);
      taskJson = serializeBounded(normalizedTask, "task");
    } catch (error) {
      return {
        created: false,
        reason: typeof error?.code === "string" ? error.code : "INVALID_TASK",
      };
    }

    let verifiedAdmission;
    let grantDigest;
    let taskDigest;
    let idempotencyKeyDigest;
    let admissionKeyId;
    let admissionKeysetVersion;
    let admissionKeysetFingerprint;
    let preflightNowMs;
    try {
      const decoded = decodeTaskAdmissionGrantClaims(admissionGrant);
      admissionKeyId = decoded.keyId;
      const rawAdmissionKeysetVersion = this.env?.ORCHESTRATOR_LEDGER_ADMISSION_KEYSET_VERSION;
      if (typeof rawAdmissionKeysetVersion !== "string" || !/^[1-9][0-9]{0,14}$/.test(rawAdmissionKeysetVersion)) {
        throw fail("Ledger admission keyset version is not configured.", "TASK_ADMISSION_INVALID");
      }
      admissionKeysetVersion = Number(rawAdmissionKeysetVersion);
      if (!Number.isSafeInteger(admissionKeysetVersion)) throw fail("Ledger admission keyset version is invalid.", "TASK_ADMISSION_INVALID");
      preflightNowMs = Date.now();
      const admissionPublicKeys = this.env?.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS;
      const admissionKeyStatus = this.env?.ORCHESTRATOR_LEDGER_ADMISSION_KEY_STATUS;
      admissionKeysetFingerprint = await taskAdmissionKeysetFingerprint(admissionPublicKeys, admissionKeyStatus, preflightNowMs);
      taskDigest = await taskAdmissionDigest(normalizedTask);
      idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
      const requestDigest = await taskAdmissionRequestDigest({
        principalId: decoded.claims.sub,
        tenantId: normalizedTask.tenantId,
        projectId: normalizedTask.projectId,
        taskId: normalizedTask.taskId,
        taskDigest,
        action: decoded.claims.action,
        resourceDigest: decoded.claims.resourceDigest,
        idempotencyKeyDigest,
        inputHash,
        admissionId: decoded.claims.admissionId,
      });
      grantDigest = await taskAdmissionGrantDigest(admissionGrant);
      verifiedAdmission = await verifyTaskAdmissionGrant(
        this.env?.ORCHESTRATOR_LEDGER_ADMISSION_PUBLIC_KEYS,
        admissionGrant,
        {
          principalId: decoded.claims.sub,
          tenantId: normalizedTask.tenantId,
          projectId: normalizedTask.projectId,
          taskId: normalizedTask.taskId,
          taskDigest,
          requestDigest,
          action: decoded.claims.action,
          resourceDigest: decoded.claims.resourceDigest,
          idempotencyKeyDigest,
          inputHash,
          membershipId: decoded.claims.membershipId,
          membershipVersion: decoded.claims.membershipVersion,
          policyScopeEpoch: decoded.claims.policyScopeEpoch,
          policyRuleVersion: decoded.claims.policyRuleVersion,
          policyRuleResourceDigest: decoded.claims.policyRuleResourceDigest,
          policyDecisionId: decoded.claims.policyDecisionId,
          admissionId: decoded.claims.admissionId,
          signerKeysetVersion: decoded.claims.signerKeysetVersion,
          jti: decoded.claims.jti,
          issuedAt: decoded.claims.iat,
          expiresAt: decoded.claims.exp,
          nowMs: preflightNowMs,
        },
        {
          keysetVersion: admissionKeysetVersion,
          keyStatusSet: admissionKeyStatus,
        },
      );
    } catch {
      return { created: false, reason: "TASK_ADMISSION_INVALID" };
    }

    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        workerAssertion,
        {
          subject: "orchestrator-scheduler",
          role: "system",
          operation: "createTask",
          nowMs: preflightNowMs,
        },
      );
    } catch {
      return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      // Re-sample the Durable Object wall clock inside the commit boundary.
      // The request timestamp and asynchronous crypto time cannot authorize a
      // grant that expires before this transaction commits.
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:orchestrator-scheduler",
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const effectiveNowMs = Math.max(commitTimeCandidateMs, previousClock?.last_seen_ms ?? commitTimeCandidateMs);
      const effectiveNowSeconds = Math.floor(effectiveNowMs / 1000);
      if (verifiedAdmission.exp <= effectiveNowSeconds) {
        return { created: false, reason: "TASK_ADMISSION_EXPIRED" };
      }
      if (verifiedAdmission.iat > effectiveNowSeconds + 30) {
        return { created: false, reason: "TASK_ADMISSION_INVALID" };
      }
      const keysetState = sql.exec(
        "SELECT version, fingerprint FROM orchestrator_admission_keyset_state WHERE singleton = 1",
      ).toArray()[0];
      if (keysetState && admissionKeysetVersion < keysetState.version) {
        return { created: false, reason: "TASK_ADMISSION_KEYSET_ROLLBACK" };
      }
      if (keysetState && admissionKeysetVersion === keysetState.version &&
          admissionKeysetFingerprint !== keysetState.fingerprint) {
        return { created: false, reason: "TASK_ADMISSION_KEYSET_VERSION_REUSE" };
      }

      // Consumption is in the same synchronous transaction as Task, Receipt,
      // Claim Candidate and Outbox persistence. SQL failures roll all of them back.
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, effectiveNowMs);
      if (consumedNowMs === null) {
        return { created: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }

      const scopedIdempotencyKey = tenantProjectIdempotencyKey(
        normalizedTask.tenantId, normalizedTask.projectId, idempotencyKey,
      );
      const existing = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ?",
        scopedIdempotencyKey, normalizedTask.tenantId, normalizedTask.projectId,
      ).toArray()[0];
      if (existing) {
        if (existing.input_hash !== inputHash || existing.task_id !== normalizedTask.taskId) {
          return { created: false, conflict: true, reason: "IDEMPOTENCY_CONFLICT" };
        }
        const receiptRows = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          normalizedTask.taskId, normalizedTask.tenantId, normalizedTask.projectId,
        ).toArray();
        if (receiptRows.length !== 1) {
          return {
            created: false,
            reason: receiptRows.length === 0 ? "TASK_ADMISSION_RECEIPT_MISSING" : "LEDGER_INTEGRITY_ERROR",
          };
        }
        const receiptRow = receiptRows[0];
        if (receiptRow.grant_digest !== grantDigest ||
            receiptRow.task_digest !== taskDigest ||
            receiptRow.action !== verifiedAdmission.action ||
            receiptRow.resource_digest !== verifiedAdmission.resourceDigest ||
            receiptRow.idempotency_key_digest !== idempotencyKeyDigest ||
            receiptRow.input_hash !== inputHash ||
            receiptRow.admission_id !== verifiedAdmission.admissionId ||
            receiptRow.jti !== verifiedAdmission.jti ||
            receiptRow.signer_keyset_version !== verifiedAdmission.signerKeysetVersion) {
          return { created: false, conflict: true, reason: "TASK_ADMISSION_RECEIPT_MISMATCH" };
        }
        const replayIntegrity = taskAdmissionIntegrityFromRows(existing, receiptRows, {
          taskId: normalizedTask.taskId,
          tenantId: normalizedTask.tenantId,
          projectId: normalizedTask.projectId,
        });
        if (!replayIntegrity.valid) {
          return { created: false, reason: "LEDGER_INTEGRITY_ERROR" };
        }
        const outboxIdempotencyKey = tenantProjectIdempotencyKey(
          normalizedTask.tenantId, normalizedTask.projectId, "task.admitted:" + grantDigest,
        );
        const outboxRow = sql.exec(
          "SELECT * FROM orchestrator_outbox_events WHERE idempotency_key = ? AND tenant_id = ? AND project_id = ? AND task_id = ? AND event_type = ?",
          outboxIdempotencyKey, normalizedTask.tenantId, normalizedTask.projectId, normalizedTask.taskId, "task.admitted",
        ).toArray()[0];
        if (!outboxRow) {
          return { created: false, reason: "TASK_ADMISSION_OUTBOX_MISSING" };
        }
        persistAdmissionKeysetState(sql, admissionKeysetVersion, admissionKeysetFingerprint, consumedNowMs);
        return {
          created: false,
          replay: true,
          task: replayIntegrity.task,
          admissionReceipt: taskAdmissionReceiptFromRow(receiptRow),
          outbox: { enqueued: false, replay: true, event: outboxFromRow(outboxRow) },
        };
      }

      const taskIdExisting = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ?",
        normalizedTask.taskId,
      ).toArray()[0];
      if (taskIdExisting) {
        return { created: false, conflict: true, reason: "TASK_ID_CONFLICT" };
      }

      const reusedGrant = sql.exec(
        "SELECT admission_id, jti, task_id FROM orchestrator_task_admission_receipts " +
          "WHERE admission_id = ? OR jti = ? OR task_id = ?",
        verifiedAdmission.admissionId, verifiedAdmission.jti, normalizedTask.taskId,
      ).toArray()[0];
      if (reusedGrant) {
        return { created: false, reason: "TASK_ADMISSION_INVALID" };
      }

      sql.exec(
        "INSERT INTO orchestrator_tasks (task_id, idempotency_key, input_hash, state, version, task_json, created_at, updated_at, tenant_id, project_id, agent_round) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        normalizedTask.taskId, scopedIdempotencyKey, inputHash, normalizedTask.state,
        normalizedTask.version, taskJson, normalizedTask.createdAt, normalizedTask.updatedAt,
        normalizedTask.tenantId, normalizedTask.projectId, normalizedTask.agentRound,
      );

      sql.exec(
        "INSERT INTO orchestrator_task_admission_receipts (" +
          "admission_id, jti, task_id, tenant_id, project_id, principal_id, action, resource_digest, task_digest, " +
          "idempotency_key_digest, input_hash, membership_id, membership_version, " +
          "policy_scope_epoch, policy_rule_version, policy_rule_resource_digest, policy_decision_id, " +
          "issued_at, expires_at, key_id, signer_keyset_version, grant_digest, created_at, task_snapshot_json" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        verifiedAdmission.admissionId, verifiedAdmission.jti, normalizedTask.taskId,
        normalizedTask.tenantId, normalizedTask.projectId, verifiedAdmission.sub,
        verifiedAdmission.action, verifiedAdmission.resourceDigest, taskDigest,
        idempotencyKeyDigest, inputHash, verifiedAdmission.membershipId,
        verifiedAdmission.membershipVersion, verifiedAdmission.policyScopeEpoch,
        verifiedAdmission.policyRuleVersion, verifiedAdmission.policyRuleResourceDigest,
        verifiedAdmission.policyDecisionId, verifiedAdmission.iat, verifiedAdmission.exp,
        admissionKeyId, verifiedAdmission.signerKeysetVersion, grantDigest, consumedNowMs, taskJson,
      );
      // The task becomes claimable only after its immutable Receipt exists.
      syncClaimCandidateInTransaction(sql, normalizedTask.taskId);

      const outboxInput = validateOutboxInput({
        eventId: "task-admitted-" + grantDigest.slice(0, 40),
        idempotencyKey: "task.admitted:" + grantDigest,
        taskId: normalizedTask.taskId,
        tenantId: normalizedTask.tenantId,
        projectId: normalizedTask.projectId,
        eventType: "task.admitted",
        now: consumedNowMs,
        payload: {
          admissionId: verifiedAdmission.admissionId,
          tenantId: normalizedTask.tenantId,
          projectId: normalizedTask.projectId,
          taskId: normalizedTask.taskId,
          principalId: verifiedAdmission.sub,
          taskDigest,
          action: verifiedAdmission.action,
          resourceDigest: verifiedAdmission.resourceDigest,
          idempotencyKeyDigest,
          inputHash,
          membershipId: verifiedAdmission.membershipId,
          membershipVersion: verifiedAdmission.membershipVersion,
          policyScopeEpoch: verifiedAdmission.policyScopeEpoch,
          policyRuleVersion: verifiedAdmission.policyRuleVersion,
          policyRuleResourceDigest: verifiedAdmission.policyRuleResourceDigest,
          policyDecisionId: verifiedAdmission.policyDecisionId,
          signerKeysetVersion: verifiedAdmission.signerKeysetVersion,
          grantDigest,
        },
      });
      const outbox = enqueueOutboxInTransaction(sql, outboxInput);
      if (!outbox.enqueued) {
        throw fail("Task Admission Outbox event could not be committed.", "TASK_ADMISSION_OUTBOX_CONFLICT");
      }
      persistAdmissionKeysetState(sql, admissionKeysetVersion, admissionKeysetFingerprint, consumedNowMs);

      const receiptRow = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE admission_id = ?",
        verifiedAdmission.admissionId,
      ).toArray()[0];
      return {
        created: true,
        task: normalizedTask,
        admissionReceipt: taskAdmissionReceiptFromRow(receiptRow),
        outbox,
      };
    });
  }

  reconcileTaskAdmission({ taskId, tenantId, projectId, idempotencyKey, inputHash } = {}) {
    try {
      identifier(taskId, "taskId");
      identifier(tenantId, "tenantId");
      identifier(projectId, "projectId");
      identifier(idempotencyKey, "idempotencyKey");
      hash(inputHash, "inputHash");
    } catch {
      return { outcome: "INVALID_SCOPE" };
    }
    const scopedIdempotencyKey = tenantProjectIdempotencyKey(
      tenantId, projectId, idempotencyKey,
    );
    const idempotencyKeyDigestPromise = admissionTextDigest(idempotencyKey);
    return idempotencyKeyDigestPromise.then(idempotencyKeyDigest =>
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        const row = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE idempotency_key=? AND tenant_id=? AND project_id=?",
          scopedIdempotencyKey, tenantId, projectId,
        ).toArray()[0];
        if (!row) {
          const taskCollision = sql.exec(
            "SELECT task_id FROM orchestrator_tasks WHERE task_id=? AND tenant_id=? AND project_id=?",
            taskId, tenantId, projectId,
          ).toArray()[0];
          return taskCollision
            ? { outcome: "CONFLICT", reason: "TASK_ID_BOUND_TO_DIFFERENT_IDENTITY" }
            : { outcome: "NOT_FOUND" };
        }
        if (row.task_id !== taskId || row.input_hash !== inputHash) {
          return { outcome: "CONFLICT", reason: "IDEMPOTENCY_IDENTITY_MISMATCH" };
        }
        const receiptRows = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id=? AND tenant_id=? AND project_id=?",
          taskId, tenantId, projectId,
        ).toArray();
        if (receiptRows.length !== 1) {
          return { outcome: "INTEGRITY_ERROR", reason: "ADMISSION_RECEIPT_MISSING_OR_AMBIGUOUS" };
        }
        const receipt = receiptRows[0];
        if (receipt.idempotency_key_digest !== idempotencyKeyDigest ||
            receipt.input_hash !== inputHash) {
          return { outcome: "INTEGRITY_ERROR", reason: "ADMISSION_RECEIPT_MISSING_OR_MISMATCHED" };
        }
        const integrity = taskAdmissionIntegrityFromRows(row, receiptRows, {
          taskId, tenantId, projectId,
        });
        if (!integrity.valid) {
          return { outcome: "INTEGRITY_ERROR", reason: "LEDGER_INTEGRITY_ERROR" };
        }
        const outboxKey = tenantProjectIdempotencyKey(
          tenantId, projectId, "task.admitted:" + receipt.grant_digest,
        );
        const outbox = sql.exec(
          "SELECT event_id FROM orchestrator_outbox_events WHERE idempotency_key=? " +
          "AND tenant_id=? AND project_id=? AND task_id=? AND event_type='task.admitted'",
          outboxKey, tenantId, projectId, taskId,
        ).toArray()[0];
        if (!outbox) {
          return { outcome: "INTEGRITY_ERROR", reason: "ADMISSION_OUTBOX_MISSING" };
        }
        return {
          outcome: "COMMITTED",
          task: integrity.task,
          receipt: taskAdmissionReceiptFromRow(receipt),
          outboxEventId: outbox.event_id,
        };
      }),
    );
  }

  getTask({ taskId, tenantId, projectId } = {}) {
    try {
      identifier(taskId, "taskId");
      identifier(tenantId, "tenantId");
      identifier(projectId, "projectId");
    } catch {
      return null;
    }
    const sql = this.ctx.storage.sql;
    const row = sql.exec(
      "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
      taskId, tenantId, projectId,
    ).toArray()[0];
    if (!row) return null;
    const integrity = taskAdmissionIntegrityFromSql(sql, row, { taskId, tenantId, projectId });
    if (integrity.receiptCount === 0) return taskFromRow(row);
    return integrity.valid ? integrity.task : null;
  }

  async readExecutionState({ taskId, tenantId, projectId, workerId, workerAssertion, now } = {}) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { read: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(taskId, "taskId");
    identifier(workerId, "workerId");
    timestamp(now);

    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId,
        role: "agent",
        operation: "readExecutionState",
        tenantId,
        projectId,
        taskId,
        nowMs: now,
      });
    } catch {
      return { read: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }

    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) {
        return { read: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, effectiveNowMs);
      if (consumedNowMs === null) {
        return { read: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }

      const row = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!row) return { read: false, reason: "NOT_FOUND" };
      const admissionReceiptRows = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray();
      if (admissionReceiptRows.length === 0) {
        return { read: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const integrity = taskAdmissionIntegrityFromRows(
        row, admissionReceiptRows, { taskId, tenantId, projectId },
      );
      if (!integrity.valid) return { read: false, reason: "LEDGER_INTEGRITY_ERROR" };
      const admissionReceipt = integrity.admissionReceipt;
      const task = integrity.task;
      const assignedExecutorId = task.executorId ?? task.assignedAgentId;
      if (assignedExecutorId !== workerId) return { read: false, reason: "NOT_FOUND" };

      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      if (lease?.worker_id && lease.worker_id !== workerId) {
        return { read: false, reason: "NOT_FOUND" };
      }

      if (lease && lease.lease_generation > 0) {
        const receipt = sql.exec(
          "SELECT executor_id, lease_generation, start_reservation_id, permit_jti " +
          "FROM orchestrator_execution_start_receipts " +
          "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
          taskId, tenantId, projectId, lease.lease_generation,
        ).toArray()[0];
        if (!receipt ||
            receipt.executor_id !== workerId ||
            receipt.lease_generation !== lease.lease_generation ||
            receipt.start_reservation_id !== lease.start_reservation_id ||
            receipt.permit_jti !== lease.execution_permit_jti) {
          return { read: false, reason: "LEDGER_INTEGRITY_ERROR" };
        }
      }

      const leaseCurrent = Boolean(
        lease &&
        lease.worker_id === workerId &&
        lease.lease_generation > 0 &&
        lease.lease_until > consumedNowMs &&
        ["SCHEDULED", "RUNNING"].includes(task.state),
      );
      return {
        read: true,
        workerId,
        task,
        lease: lease ? {
          leaseGeneration: lease.lease_generation,
          leaseUntil: lease.lease_until,
          startReservationId: lease.start_reservation_id,
          executionPermitJti: lease.execution_permit_jti,
        } : null,
        leaseCurrent,
        observedAt: consumedNowMs,
      };
    });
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "transitionTask", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { updated: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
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
      const integrity = taskAdmissionIntegrityFromSql(sql, row, { taskId, tenantId, projectId });
      if (integrity.receiptCount === 0) return { updated: false, reason: "TASK_ADMISSION_REQUIRED" };
      if (!integrity.valid) return { updated: false, reason: "LEDGER_INTEGRITY_ERROR" };
      const current = integrity.task;
      if (row.version !== expectedVersion || row.state !== expectedState) {
        return { updated: false, reason: "VERSION_OR_STATE_CONFLICT", task: current };
      }
      // Every transition is lease-fenced. Never let a caller bypass fencing by
      // changing the self-declared actor role from "agent" to "owner"/"system".
      if (actor?.role !== "agent" || typeof workerId !== "string" ||
          workerId !== actor?.id ||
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
      // Authenticate, scope-check, lease-fence, and consume the one-time assertion first.
      // Then fail closed before any task, lease, or outbox state can be mutated.
      // The Gateway check is defense in depth; this Ledger check is authoritative.
      if (nextState === "VERIFYING") {
        return { updated: false, reason: "ARTIFACT_VERIFICATION_UNAVAILABLE" };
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
      // Every Executor outcome relinquishes its Lease atomically; VERIFYING hands ownership to independent review.
      if (isTerminalTaskState(next.state) || ["VERIFYING", "BLOCKED", "FAILED", "RETRY_WAIT"].includes(next.state)) {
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
          throw fail("Executor outcome transition failed to invalidate its execution Lease; transaction rolled back.", "LEASE_TERMINALIZATION_FAILED");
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "recordMessage", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { accepted: false, reason: "AUTHENTICATED_SENDER_REQUIRED" };
    }
    // Authenticate the sender before inspecting the untrusted message envelope.
    // Time-dependent envelope validation uses the issuer's effective high-water time.
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const task = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!task) return { accepted: false, reason: "TASK_NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { accepted: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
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
        const authenticatedSender = { id: verifiedAssertion.subject, authenticated: true, identityVerified: true };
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

  async claimTask({ workerId, workerAssertion, leaseMs, now, taskId, tenantId, projectId, reconciliationEvidence, claimOperationId } = {}) {
    if (!hasTenantProjectScope(tenantId, projectId)) {
      return { claimed: false, reason: "TENANT_PROJECT_SCOPE_REQUIRED" };
    }
    identifier(workerId, "workerId");
    identifier(claimOperationId, "claimOperationId");
    validLeaseMs(leaseMs);
    timestamp(now);
    const trustedNowMs = Date.now();
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "claimTask", tenantId, projectId, taskId: taskId ?? null, claimOperationId, nowMs: trustedNowMs,
      });
    } catch {
      return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    if (taskId !== undefined) identifier(taskId, "taskId");

    const verifiedReconciliationEvidence = reconciliationEvidence
      ? await verifyReconciliationEvidence(
        this.env?.LEDGER_RECONCILIATION_EVIDENCE_KEYS,
        this.env?.LEDGER_RECONCILIATION_EVIDENCE_ISSUERS,
        reconciliationEvidence,
        { taskId: taskId ?? reconciliationEvidence?.taskId, tenantId, projectId, nowMs: trustedNowMs },
      )
      : null;
    const hasReconciliationEvidence = Boolean(verifiedReconciliationEvidence);
    const reconciliationEvidenceHash = hasReconciliationEvidence
      ? await sha256Canonical(reconciliationEvidence)
      : null;
    const sql = this.ctx.storage.sql;

    // Phase A: read a stable Task/Receipt/Lease snapshot. This transaction ends
    // before TenantDirectory is called; Durable Objects never share a transaction.
    const preflight = this.ctx.storage.transactionSync(() => {
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:" + workerId,
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const confirmedNowMs = advanceLedgerClock(
        sql, commitTimeCandidateMs, "worker:" + workerId,
      );
      if (confirmedNowMs === null) {
        return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (hasReconciliationEvidence &&
          !isReconciliationEvidenceTimeValidAt(verifiedReconciliationEvidence, confirmedNowMs)) {
        return { ok: false, reason: "RECONCILIATION_REQUIRED" };
      }
      pruneConsumedReconciliationEvidenceInTransaction(sql, tenantId, projectId, confirmedNowMs);

      // A committed claim is replayable only by the same caller-generated,
      // assertion-bound logical operation ID. A new operation targeting the
      // same Task must not inherit another operation's successful response.
      const operationReceipt = sql.exec(
        "SELECT * FROM orchestrator_execution_start_receipts " +
        "WHERE tenant_id = ? AND project_id = ? AND claim_operation_id = ?",
        tenantId, projectId, claimOperationId,
      ).toArray()[0];
      if (operationReceipt) {
        if ((taskId && operationReceipt.task_id !== taskId) ||
            operationReceipt.executor_id !== workerId ||
            operationReceipt.claim_operation_id !== claimOperationId) {
          return { ok: false, reason: "CLAIM_OPERATION_CONFLICT" };
        }
        const operationTaskRow = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          operationReceipt.task_id, tenantId, projectId,
        ).toArray()[0];
        const operationAdmissionReceiptRows = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          operationReceipt.task_id, tenantId, projectId,
        ).toArray();
        const operationAdmissionReceiptRow = operationAdmissionReceiptRows.length === 1
          ? operationAdmissionReceiptRows[0]
          : null;
        const operationLease = sql.exec(
          "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          operationReceipt.task_id, tenantId, projectId,
        ).toArray()[0];
        const operationIntegrity = taskAdmissionIntegrityFromRows(
          operationTaskRow,
          operationAdmissionReceiptRows,
          { taskId: operationReceipt.task_id, tenantId, projectId },
        );
        const operationTask = operationIntegrity.task;
        const operationExecutor = operationTask?.executorId ?? operationTask?.assignedAgentId;
        if (!operationIntegrity.valid) {
          return { ok: false, reason: "LEDGER_INTEGRITY_ERROR" };
        }
        if (!operationTaskRow || !operationAdmissionReceiptRow || !operationLease ||
            operationExecutor !== workerId ||
            operationReceipt.lease_generation !== operationLease.lease_generation ||
            operationReceipt.start_reservation_id !== operationLease.start_reservation_id ||
            operationReceipt.permit_jti !== operationLease.execution_permit_jti ||
            operationLease.worker_id !== workerId ||
            operationLease.lease_until <= confirmedNowMs) {
          return { ok: false, reason: "CLAIM_OPERATION_NOT_ACTIVE" };
        }
        const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
        if (consumedNowMs === null) return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
        return {
          ok: true,
          replay: true,
          result: {
            claimed: true,
            replay: true,
            task: operationTask,
            admissionReceipt: taskAdmissionReceiptFromRow(operationAdmissionReceiptRow),
            workerId,
            leaseGeneration: operationLease.lease_generation,
            leaseUntil: operationLease.lease_until,
            reconciliationRequired: false,
            startReservationId: operationReceipt.start_reservation_id,
            executionPermitJti: operationReceipt.permit_jti,
            claimOperationId,
          },
        };
      }

      const fencedOperation = sql.exec(
        "SELECT start_reservation_id FROM orchestrator_execution_start_fence_events " +
          "WHERE tenant_id = ? AND project_id = ? AND claim_operation_id = ?",
        tenantId, projectId, claimOperationId,
      ).toArray()[0];
      if (fencedOperation) return { ok: false, reason: "EXECUTION_START_STALE" };

      let row;
      if (taskId) {
        row = sql.exec(
          "SELECT task.* FROM orchestrator_tasks AS task " +
            "INNER JOIN orchestrator_task_admission_receipts AS admission " +
            "ON admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
            "WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
            "ORDER BY task.created_at, task.task_id LIMIT 1",
          taskId, tenantId, projectId,
        ).toArray()[0];
      } else {
        // Candidate discovery may update the bounded index, but it never crosses
        // the Durable Object boundary or consumes an assertion.
        reconcileClaimCandidatesInBoundedBatch(sql, workerId, tenantId, projectId, confirmedNowMs);
        const candidateRow = sql.exec(
          "SELECT task.* FROM orchestrator_claim_candidates AS candidate " +
            "INNER JOIN orchestrator_tasks AS task ON task.task_id = candidate.task_id " +
            "INNER JOIN orchestrator_task_admission_receipts AS admission ON admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
            "WHERE candidate.executor_id = ? AND candidate.tenant_id = ? AND candidate.project_id = ? " +
            "AND task.tenant_id = ? AND task.project_id = ? AND task.state IN ('SCHEDULED','RUNNING') " +
               "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = candidate.executor_id " +
               "AND NOT EXISTS (SELECT 1 FROM orchestrator_execution_leases AS lease " +
                 "WHERE lease.task_id = task.task_id AND lease.tenant_id = task.tenant_id AND lease.project_id = task.project_id " +
                 "AND (lease.worker_id IS NOT NULL OR lease.lease_until != 0)) " +
               "ORDER BY candidate.created_at, candidate.task_id LIMIT 1",
          workerId, tenantId, projectId, tenantId, projectId,
        ).toArray()[0];
        let evidenceRow;
        if (hasReconciliationEvidence) {
          evidenceRow = sql.exec(
            "SELECT task.* FROM orchestrator_tasks AS task " +
              "INNER JOIN orchestrator_task_admission_receipts AS admission ON admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
              "INNER JOIN orchestrator_execution_leases AS lease ON lease.task_id = task.task_id " +
              "WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? " +
              "AND lease.tenant_id = ? AND lease.project_id = ? AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
              "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? " +
              "AND lease.worker_id = ? AND lease.lease_until <= ? AND lease.lease_generation = ? LIMIT 1",
            verifiedReconciliationEvidence.taskId, tenantId, projectId, tenantId, projectId, workerId,
            verifiedReconciliationEvidence.previousOwnerId, confirmedNowMs, verifiedReconciliationEvidence.priorGeneration,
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
        const unadmitted = taskId
          ? sql.exec(
            "SELECT 1 FROM orchestrator_tasks AS task WHERE task.task_id = ? AND task.tenant_id = ? AND task.project_id = ? " +
              "AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') AND NOT EXISTS (" +
              "SELECT 1 FROM orchestrator_task_admission_receipts AS admission WHERE admission.task_id = task.task_id " +
              "AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id) LIMIT 1",
            taskId, tenantId, projectId,
          ).toArray()[0]
          : sql.exec(
            "SELECT 1 FROM orchestrator_tasks AS task WHERE task.tenant_id = ? AND task.project_id = ? " +
              "AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
              "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? " +
              "AND NOT EXISTS (SELECT 1 FROM orchestrator_task_admission_receipts AS admission " +
              "WHERE admission.task_id = task.task_id AND admission.tenant_id = task.tenant_id " +
              "AND admission.project_id = task.project_id) LIMIT 1",
            tenantId, projectId, workerId,
          ).toArray()[0];
        if (unadmitted) return { ok: false, reason: "TASK_ADMISSION_REQUIRED" };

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
            "SELECT 1 FROM orchestrator_tasks AS task INNER JOIN orchestrator_execution_leases AS lease ON lease.task_id = task.task_id " +
              "WHERE task.tenant_id = ? AND task.project_id = ? AND lease.tenant_id = ? AND lease.project_id = ? " +
              "AND task.state IN ('SCHEDULED','RUNNING','VERIFYING') " +
              "AND COALESCE(json_extract(task.task_json, '$.executorId'), json_extract(task.task_json, '$.assignedAgentId')) = ? " +
              "AND lease.worker_id IS NOT NULL AND lease.lease_until <= ? " +
              "AND (? = 0 OR lease.task_id != ? OR lease.lease_generation != ? OR lease.worker_id != ?) LIMIT 1",
            tenantId, projectId, tenantId, projectId, workerId, confirmedNowMs, hasReconciliationEvidence ? 1 : 0,
            hasReconciliationEvidence ? verifiedReconciliationEvidence.taskId : "",
            hasReconciliationEvidence ? verifiedReconciliationEvidence.priorGeneration : -1,
            hasReconciliationEvidence ? verifiedReconciliationEvidence.previousOwnerId : "",
          ).toArray()[0]);
        }
        return {
          ok: false,
          reason: blockedByReconciliation ? "RECONCILIATION_REQUIRED"
            : assigneeMismatch ? "ASSIGNEE_MISMATCH"
            : "NO_TASK_AVAILABLE",
        };
      }

      const receiptRows = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        row.task_id, tenantId, projectId,
      ).toArray();
      if (receiptRows.length === 0) return { ok: false, reason: "TASK_ADMISSION_REQUIRED" };
      const integrity = taskAdmissionIntegrityFromRows(
        row, receiptRows, { taskId: row.task_id, tenantId, projectId },
      );
      if (!integrity.valid) return { ok: false, reason: "LEDGER_INTEGRITY_ERROR" };
      const taskProjection = integrity.task;
      const admissionReceipt = integrity.admissionReceipt;
      const assignedAgentId = taskProjection.executorId ?? taskProjection.assignedAgentId;
      if (typeof assignedAgentId !== "string" || assignedAgentId !== workerId) {
        return { ok: false, reason: "ASSIGNEE_MISMATCH" };
      }

      const lease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        row.task_id, tenantId, projectId,
      ).toArray()[0] ?? null;

      // A retry after a lost Ledger acknowledgement returns the already-committed
      // receipt only when the exact Lease generation still belongs to this Worker.
      if (taskId && lease && lease.worker_id === workerId && lease.lease_until > confirmedNowMs &&
          lease.start_reservation_id && lease.execution_permit_jti) {
        const existingReceipt = sql.exec(
          "SELECT * FROM orchestrator_execution_start_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
          row.task_id, tenantId, projectId, lease.lease_generation,
        ).toArray()[0];
        if (existingReceipt &&
            existingReceipt.start_reservation_id === lease.start_reservation_id &&
            existingReceipt.permit_jti === lease.execution_permit_jti &&
            existingReceipt.claim_operation_id === claimOperationId) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
          if (consumedNowMs === null) return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
          return {
            ok: true,
            replay: true,
            result: {
              claimed: true,
              replay: true,
              task: taskProjection,
              admissionReceipt,
              workerId,
              leaseGeneration: lease.lease_generation,
              leaseUntil: lease.lease_until,
              reconciliationRequired: false,
              startReservationId: existingReceipt.start_reservation_id,
              executionPermitJti: existingReceipt.permit_jti,
              claimOperationId,
            },
          };
        }
      }

      const highestFencedGeneration = Number(sql.exec(
        "SELECT COALESCE(MAX(lease_generation), 0) AS lease_generation " +
          "FROM orchestrator_execution_start_fence_events " +
          "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, row.task_id,
      ).one().lease_generation ?? 0);
      let generation = Math.max(lease?.lease_generation ?? 0, highestFencedGeneration) + 1;
      let reconciliationRequired = false;
      if (lease) {
        if (lease.worker_id !== null && lease.lease_until > confirmedNowMs) {
          return { ok: false, reason: "NO_TASK_AVAILABLE" };
        }
        if (lease.worker_id !== null && lease.lease_until <= confirmedNowMs) {
          if (!hasReconciliationEvidence ||
              verifiedReconciliationEvidence.taskId !== row.task_id ||
              verifiedReconciliationEvidence.previousOwnerId !== lease.worker_id ||
              verifiedReconciliationEvidence.priorGeneration !== lease.lease_generation) {
            return { ok: false, reason: "RECONCILIATION_REQUIRED" };
          }
          reconciliationRequired = true;
        }
      }
      if (!Number.isSafeInteger(generation) || generation < 1) {
        return { ok: false, reason: "LEASE_GENERATION_INVALID" };
      }
      if (reconciliationRequired && sql.exec(
        "SELECT 1 FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
        verifiedReconciliationEvidence.evidenceId,
      ).toArray()[0]) {
        return { ok: false, reason: "RECONCILIATION_REQUIRED" };
      }

      if (admissionReceipt.action.length < 1 ||
          !SHA256.test(admissionReceipt.resourceDigest) ||
          !SHA256.test(admissionReceipt.taskDigest) ||
          !IDENTIFIER.test(admissionReceipt.principalId) ||
          !IDENTIFIER.test(admissionReceipt.admissionId) ||
          !IDENTIFIER.test(admissionReceipt.jti) ||
          !IDENTIFIER.test(admissionReceipt.membershipId) ||
          !Number.isSafeInteger(admissionReceipt.membershipVersion) || admissionReceipt.membershipVersion < 1 ||
          !Number.isSafeInteger(admissionReceipt.policyScopeEpoch) || admissionReceipt.policyScopeEpoch < 0 ||
          !Number.isSafeInteger(admissionReceipt.policyRuleVersion) || admissionReceipt.policyRuleVersion < 1 ||
          !IDENTIFIER.test(admissionReceipt.policyDecisionId) ||
          !(admissionReceipt.policyRuleResourceDigest === "*" || SHA256.test(admissionReceipt.policyRuleResourceDigest))) {
        return { ok: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
      }

      if (taskProjection.state === "VERIFYING") {
        const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
        if (consumedNowMs === null) {
          return { ok: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
        }
        return { ok: false, reason: "ARTIFACT_VERIFICATION_UNAVAILABLE" };
      }

      return {
        ok: true,
        replay: false,
        taskId: row.task_id,
        taskJson: row.task_json,
        taskVersion: row.version,
        taskState: taskProjection.state,
        taskStateColumn: row.state,
        taskUpdatedAt: row.updated_at,
        taskProjection,
        admissionReceipt,
        admissionReceiptJson: canonicalJson(admissionReceipt),
        lease: lease ? {
          workerId: lease.worker_id,
          leaseGeneration: lease.lease_generation,
          leaseUntil: lease.lease_until,
          updatedAt: lease.updated_at,
          startReservationId: lease.start_reservation_id ?? null,
          executionPermitJti: lease.execution_permit_jti ?? null,
        } : null,
        leaseGeneration: generation,
        reconciliationRequired,
        preflightNowMs: confirmedNowMs,
      };
    });
    if (!preflight.ok) return { claimed: false, reason: preflight.reason };
    if (preflight.replay) return preflight.result;

    // Snapshot fingerprints are persisted with a Ledger-side intent before
    // the external Directory call. They allow a post-eviction retry to fence
    // an abandoned generation without trusting volatile instance memory.
    const taskDigest = await sha256Canonical(preflight.taskJson);
    const admissionReceiptDigest = await sha256Canonical(preflight.admissionReceipt);
    const leaseDigest = await sha256Canonical(preflight.lease ?? null);
    let reservationIdentity;
    let startReservationId;
    let request;
    let requestDigest;
    let attemptPrepared = false;

    for (let preparation = 0; preparation < 4; preparation += 1) {
      // Stable across retries, but scoped to every immutable claim input.
      reservationIdentity = {
        tenantId,
        projectId,
        principalId: preflight.admissionReceipt.principalId,
        taskId: preflight.taskId,
        taskDigest: preflight.admissionReceipt.taskDigest,
        admissionId: preflight.admissionReceipt.admissionId,
        admissionReceiptJti: preflight.admissionReceipt.jti,
        membershipId: preflight.admissionReceipt.membershipId,
        membershipVersion: preflight.admissionReceipt.membershipVersion,
        policyScopeEpoch: preflight.admissionReceipt.policyScopeEpoch,
        policyRuleVersion: preflight.admissionReceipt.policyRuleVersion,
        policyDecisionId: preflight.admissionReceipt.policyDecisionId,
        policyRuleResourceDigest: preflight.admissionReceipt.policyRuleResourceDigest,
        action: preflight.admissionReceipt.action,
        resourceDigest: preflight.admissionReceipt.resourceDigest,
        taskVersion: preflight.taskVersion,
        taskState: preflight.taskState,
        executorId: workerId,
        leaseGeneration: preflight.leaseGeneration,
        claimOperationId,
      };
      startReservationId = "start-" + await sha256Canonical(reservationIdentity);
      request = { ...reservationIdentity, startReservationId };
      requestDigest = await sha256Canonical(request);

      const preparationResult = this.ctx.storage.transactionSync(() => {
        const currentTaskRow = sql.exec(
          "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          preflight.taskId, tenantId, projectId,
        ).toArray()[0];
        const currentReceiptRow = sql.exec(
          "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          preflight.taskId, tenantId, projectId,
        ).toArray()[0];
        const currentLease = sql.exec(
          "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
          preflight.taskId, tenantId, projectId,
        ).toArray()[0] ?? null;
        const sameTaskSnapshot = currentTaskRow &&
          currentTaskRow.version === preflight.taskVersion &&
          currentTaskRow.state === preflight.taskStateColumn &&
          currentTaskRow.updated_at === preflight.taskUpdatedAt &&
          currentTaskRow.task_json === preflight.taskJson;
        const sameReceiptSnapshot = currentReceiptRow &&
          canonicalJson(taskAdmissionReceiptFromRow(currentReceiptRow)) === preflight.admissionReceiptJson;
        const sameLeaseSnapshot = (!currentLease && !preflight.lease) ||
          (currentLease && preflight.lease &&
            currentLease.worker_id === preflight.lease.workerId &&
            currentLease.lease_generation === preflight.lease.leaseGeneration &&
            currentLease.lease_until === preflight.lease.leaseUntil &&
            currentLease.updated_at === preflight.lease.updatedAt &&
            (currentLease.start_reservation_id ?? null) === preflight.lease.startReservationId &&
            (currentLease.execution_permit_jti ?? null) === preflight.lease.executionPermitJti);
        if (!sameTaskSnapshot || !sameReceiptSnapshot || !sameLeaseSnapshot) {
          return { ok: false, reason: "EXECUTION_START_STALE" };
        }

        const operationAttempt = sql.exec(
          "SELECT * FROM orchestrator_execution_start_attempts " +
            "WHERE tenant_id = ? AND project_id = ? AND claim_operation_id = ?",
          tenantId, projectId, claimOperationId,
        ).toArray()[0];
        if (operationAttempt) {
          if (operationAttempt.status === "FENCED") {
            return { ok: false, reason: "EXECUTION_START_STALE" };
          }
          if (operationAttempt.status === "REJECTED") {
            return { ok: false, reason: "EXECUTION_START_AUTHORIZATION_STALE" };
          }
          if (operationAttempt.status === "COMMITTED") {
            throw fail("A committed execution-start attempt has no matching receipt.", "LEDGER_SCHEMA_CORRUPT");
          }
          if (operationAttempt.request_digest !== requestDigest ||
              operationAttempt.start_reservation_id !== startReservationId) {
            return { ok: false, reason: "CLAIM_OPERATION_CONFLICT" };
          }
          if (operationAttempt.task_digest !== taskDigest ||
              operationAttempt.admission_receipt_digest !== admissionReceiptDigest ||
              operationAttempt.lease_digest !== leaseDigest ||
              operationAttempt.lease_generation !== preflight.leaseGeneration) {
            const reason = operationAttempt.task_digest !== taskDigest ||
                operationAttempt.preflight_task_version !== preflight.taskVersion ||
                operationAttempt.preflight_task_state !== preflight.taskStateColumn ||
                operationAttempt.preflight_task_updated_at !== preflight.taskUpdatedAt
              ? "TASK_SNAPSHOT_CHANGED"
              : operationAttempt.admission_receipt_digest !== admissionReceiptDigest
                ? "ADMISSION_RECEIPT_CHANGED"
                : operationAttempt.lease_digest !== leaseDigest
                  ? "LEASE_SNAPSHOT_CHANGED"
                  : "LEASE_GENERATION_CHANGED";
            fencePreparedExecutionStartAttemptInTransaction(sql, operationAttempt, {
              observedTaskRow: currentTaskRow,
              observedLease: currentLease,
              reason,
              nowMs: Date.now(),
            });
            return { ok: false, reason: "EXECUTION_START_STALE" };
          }
          return { ok: true, reused: true };
        }

        const pendingAttempts = sql.exec(
          "SELECT * FROM orchestrator_execution_start_attempts " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ? AND status = 'PREPARED' " +
            "ORDER BY lease_generation",
          tenantId, projectId, preflight.taskId,
        ).toArray();
        for (const pendingAttempt of pendingAttempts) {
          const samePendingSnapshot =
            pendingAttempt.task_digest === taskDigest &&
            pendingAttempt.admission_receipt_digest === admissionReceiptDigest &&
            pendingAttempt.lease_digest === leaseDigest &&
            pendingAttempt.lease_generation === preflight.leaseGeneration;
          if (samePendingSnapshot) {
            return { ok: false, reason: "EXECUTION_START_ATTEMPT_PENDING" };
          }
          const reason = pendingAttempt.task_digest !== taskDigest ||
              pendingAttempt.preflight_task_version !== preflight.taskVersion ||
              pendingAttempt.preflight_task_state !== preflight.taskStateColumn ||
              pendingAttempt.preflight_task_updated_at !== preflight.taskUpdatedAt
            ? "TASK_SNAPSHOT_CHANGED"
            : pendingAttempt.admission_receipt_digest !== admissionReceiptDigest
              ? "ADMISSION_RECEIPT_CHANGED"
              : pendingAttempt.lease_digest !== leaseDigest
                ? "LEASE_SNAPSHOT_CHANGED"
                : "LEASE_GENERATION_CHANGED";
          fencePreparedExecutionStartAttemptInTransaction(sql, pendingAttempt, {
            observedTaskRow: currentTaskRow,
            observedLease: currentLease,
            reason,
            nowMs: Date.now(),
          });
        }

        const highestFencedGeneration = Number(sql.exec(
          "SELECT COALESCE(MAX(lease_generation), 0) AS lease_generation " +
            "FROM orchestrator_execution_start_fence_events " +
            "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
          tenantId, projectId, preflight.taskId,
        ).one().lease_generation ?? 0);
        const expectedGeneration = Math.max(currentLease?.lease_generation ?? 0, highestFencedGeneration) + 1;
        if (expectedGeneration !== preflight.leaseGeneration) {
          return { ok: false, retryGeneration: expectedGeneration };
        }

        sql.exec(
          "INSERT INTO orchestrator_execution_start_attempts (" +
            "start_reservation_id, request_digest, tenant_id, project_id, task_id, claim_operation_id, " +
            "executor_id, lease_generation, task_digest, admission_receipt_digest, lease_digest, " +
            "preflight_task_version, preflight_task_state, preflight_task_updated_at, " +
            "preflight_lease_generation, status, fence_reason, created_at, updated_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PREPARED', NULL, ?, ?)",
          startReservationId, requestDigest, tenantId, projectId, preflight.taskId, claimOperationId,
          workerId, preflight.leaseGeneration, taskDigest, admissionReceiptDigest, leaseDigest,
          preflight.taskVersion, preflight.taskStateColumn, preflight.taskUpdatedAt,
          preflight.lease?.leaseGeneration ?? 0, Date.now(), Date.now(),
        );
        return { ok: true, reused: false };
      });

      if (preparationResult.ok) {
        attemptPrepared = true;
        break;
      }
      if (Number.isSafeInteger(preparationResult.retryGeneration) &&
          preparationResult.retryGeneration > preflight.leaseGeneration) {
        preflight.leaseGeneration = preparationResult.retryGeneration;
        continue;
      }
      return {
        claimed: false,
        reason: preparationResult.reason === "EXECUTION_START_ATTEMPT_PENDING"
          ? "NO_TASK_AVAILABLE"
          : preparationResult.reason ?? "EXECUTION_START_STALE",
      };
    }
    if (!attemptPrepared) return { claimed: false, reason: "EXECUTION_START_STALE" };

    let directoryResult;
    try {
      const directoryAssertion = await createAgentWorkerAssertion(
        this.env?.LEDGER_WORKER_ASSERTION_KEYS,
        this.env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
        {
          subject: "orchestrator-ledger",
          operation: "reserveExecutionStart",
          tenantId,
          projectId,
          taskId: preflight.taskId,
          requestDigest,
          nowMs: Date.now(),
        },
      );
      const directoryAdapters = createTenantDirectoryAdapters(this.env?.TENANT_DIRECTORY, tenantId);
      directoryResult = await directoryAdapters.executionStartStore.reserveExecutionStart({
        ...request,
        assertion: directoryAssertion,
      });
    } catch {
      return { claimed: false, reason: "EXECUTION_START_AUTHORITY_UNAVAILABLE" };
    }
    if (!directoryResult?.reserved) {
      if (directoryResult?.reason === "EXECUTION_START_AUTHORIZATION_STALE") {
        this.ctx.storage.transactionSync(() => (
          transitionExecutionStartAttemptInTransaction(sql, startReservationId, "REJECTED", Date.now())
        ));
      } else if (directoryResult?.reason === "START_RESERVATION_CONFLICT") {
        this.ctx.storage.transactionSync(() => {
          const attempt = sql.exec(
            "SELECT * FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
            startReservationId,
          ).toArray()[0];
          const currentTaskRow = sql.exec(
            "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            preflight.taskId, tenantId, projectId,
          ).toArray()[0];
          const currentLease = sql.exec(
            "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
            preflight.taskId, tenantId, projectId,
          ).toArray()[0] ?? null;
          if (!attempt || attempt.status !== "PREPARED") {
            throw fail("Directory reservation conflict has no prepared Ledger intent.", "LEDGER_SCHEMA_CORRUPT");
          }
          fencePreparedExecutionStartAttemptInTransaction(sql, attempt, {
            observedTaskRow: currentTaskRow,
            observedLease: currentLease,
            reason: "LEASE_GENERATION_CHANGED",
            nowMs: Date.now(),
          });
        });
      }
      return {
        claimed: false,
        reason: directoryResult?.reason === "START_RESERVATION_CONFLICT"
          ? "NO_TASK_AVAILABLE"
          : directoryResult?.reason ?? "EXECUTION_START_AUTHORIZATION_STALE",
      };
    }
    const missingPermitFields = [];
    if (!directoryResult.permitIssued) missingPermitFields.push("permitIssued");
    if (typeof directoryResult.startPermit !== "string") missingPermitFields.push("startPermit");
    if (!directoryResult.startPermitKey || directoryResult.startPermitKey.status !== "active") missingPermitFields.push("activeKey");
    if (directoryResult.startPermitKey?.algorithm !== "Ed25519") missingPermitFields.push("algorithm");
    if (typeof directoryResult.startPermitKey?.keyId !== "string") missingPermitFields.push("keyId");
    if (typeof directoryResult.startPermitKey?.publicKey !== "string") missingPermitFields.push("publicKey");
    if (directoryResult.startReservationId !== startReservationId) missingPermitFields.push("reservationId");
    if (directoryResult.requestDigest !== requestDigest) missingPermitFields.push("requestDigest");
    if (missingPermitFields.length > 0) {
      console.log("EXECUTION_START_DIAG_RESPONSE", JSON.stringify({
        fields: missingPermitFields,
        permitErrorCode: directoryResult?.permitErrorCode ?? null,
      }));
      return {
        claimed: false,
        reason: directoryResult?.permitErrorCode ?? "EXECUTION_START_SIGNER_UNAVAILABLE",
      };
    }
    const responseFields = [
      "tenantId", "projectId", "principalId", "taskId", "admissionId", "admissionReceiptJti",
      "taskDigest", "executorId", "taskVersion", "taskState", "leaseGeneration",
      "membershipId", "membershipVersion", "policyScopeEpoch", "policyRuleVersion",
      "policyDecisionId", "policyRuleResourceDigest", "action", "resourceDigest", "claimOperationId",
    ];
    const mismatchedResponseFields = responseFields.filter(field => directoryResult[field] !== request[field]);
    if (mismatchedResponseFields.length > 0) {
      console.log("EXECUTION_START_DIAG_DIRECTORY_SCOPE", JSON.stringify({ fields: mismatchedResponseFields }));
      return { claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" };
    }

    const publicKeySet = canonicalJson({
      tenantId,
      keys: {
        [directoryResult.startPermitKey.keyId]: {
          algorithm: directoryResult.startPermitKey.algorithm,
          status: directoryResult.startPermitKey.status,
          publicKey: directoryResult.startPermitKey.publicKey,
        },
      },
    });
    let verifiedPermit;
    try {
      verifiedPermit = await verifyExecutionStartPermit(
        publicKeySet,
        directoryResult.startPermit,
        { ...request, requestDigest, nowMs: Date.now() },
      );
    } catch {
      console.log("EXECUTION_START_DIAG_VERIFY", JSON.stringify({
        ledgerNowMs: Date.now(),
        issuedAt: directoryResult.startPermitIssuedAt ?? null,
        expiresAt: directoryResult.startPermitExpiresAt ?? null,
        permitLength: directoryResult.startPermit.length,
        keyId: directoryResult.startPermitKey.keyId,
      }));
      return { claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" };
    }
    if (verifiedPermit.jti !== directoryResult.startPermitJti ||
        verifiedPermit.keyId !== directoryResult.startPermitKey.keyId ||
        verifiedPermit.expiresAt !== directoryResult.startPermitExpiresAt) {
      console.log("EXECUTION_START_DIAG_METADATA", JSON.stringify({
        jtiMatches: verifiedPermit.jti === directoryResult.startPermitJti,
        keyMatches: verifiedPermit.keyId === directoryResult.startPermitKey.keyId,
        expiryMatches: verifiedPermit.expiresAt === directoryResult.startPermitExpiresAt,
        verifiedExpiry: verifiedPermit.expiresAt,
        directoryExpiry: directoryResult.startPermitExpiresAt,
      }));
      return { claimed: false, reason: "EXECUTION_START_PERMIT_INVALID" };
    }
    const permitDigestBytes = new Uint8Array(await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(directoryResult.startPermit),
    ));
    const permitDigest = Array.from(permitDigestBytes, byte => byte.toString(16).padStart(2, "0")).join("");
    permitDigestBytes.fill(0);

    // Phase C: verify the permit above, then atomically consume it with the
    // Worker assertion, reconciliation evidence, and Lease generation.
    return this.ctx.storage.transactionSync(() => {
      const commitTimeCandidateMs = Date.now();
      const previousClock = sql.exec(
        "SELECT last_seen_ms FROM orchestrator_ledger_clock WHERE clock_domain = ?",
        "worker:" + workerId,
      ).toArray()[0];
      if (previousClock &&
          previousClock.last_seen_ms > commitTimeCandidateMs + LEDGER_CLOCK_BACKWARD_TOLERANCE_MS) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      const confirmedNowMs = advanceLedgerClock(sql, commitTimeCandidateMs, "worker:" + workerId);
      if (confirmedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (verifiedPermit.expiresAt <= Math.floor(confirmedNowMs / 1000)) {
        return { claimed: false, reason: "EXECUTION_START_PERMIT_EXPIRED" };
      }
      if (hasReconciliationEvidence &&
          !isReconciliationEvidenceTimeValidAt(verifiedReconciliationEvidence, confirmedNowMs)) {
        return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
      }

      const currentTaskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        preflight.taskId, tenantId, projectId,
      ).toArray()[0];
      const currentReceiptRow = sql.exec(
        "SELECT * FROM orchestrator_task_admission_receipts WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        preflight.taskId, tenantId, projectId,
      ).toArray()[0];
      const currentLease = sql.exec(
        "SELECT * FROM orchestrator_execution_leases WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        preflight.taskId, tenantId, projectId,
      ).toArray()[0] ?? null;
      const preparedAttempt = sql.exec(
        "SELECT * FROM orchestrator_execution_start_attempts WHERE start_reservation_id = ?",
        startReservationId,
      ).toArray()[0];

      // A late duplicate response may arrive after an identical request already
      // committed the Lease. Replay that exact receipt before requiring PREPARED.
      const existingFence = sql.exec(
        "SELECT start_reservation_id FROM orchestrator_execution_start_fence_events WHERE start_reservation_id = ?",
        startReservationId,
      ).toArray()[0];
      if (existingFence) return { claimed: false, reason: "EXECUTION_START_STALE" };

      const committedReceipt = sql.exec(
        "SELECT * FROM orchestrator_execution_start_receipts WHERE start_reservation_id = ?",
        startReservationId,
      ).toArray()[0];
      const currentIntegrity = taskAdmissionIntegrityFromRows(
        currentTaskRow,
        currentReceiptRow ? [currentReceiptRow] : [],
        { taskId: preflight.taskId, tenantId, projectId },
      );
      const currentSnapshotMatches = currentIntegrity.valid &&
        currentTaskRow.task_json === preflight.taskJson &&
        canonicalJson(currentIntegrity.admissionReceipt) === preflight.admissionReceiptJson;
      if (committedReceipt && !currentSnapshotMatches) {
        return { claimed: false, reason: "EXECUTION_START_STALE" };
      }
      if (committedReceipt) {
        if (currentLease && currentLease.worker_id === workerId &&
            currentLease.lease_generation === committedReceipt.lease_generation &&
            currentLease.start_reservation_id === committedReceipt.start_reservation_id &&
            currentLease.execution_permit_jti === committedReceipt.permit_jti &&
            committedReceipt.claim_operation_id === claimOperationId) {
          const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
          if (consumedNowMs === null) return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
          return {
            claimed: true,
            replay: true,
            task: currentIntegrity.task,
            admissionReceipt: preflight.admissionReceipt,
            workerId,
            leaseGeneration: currentLease.lease_generation,
            leaseUntil: currentLease.lease_until,
            reconciliationRequired: false,
            startReservationId: committedReceipt.start_reservation_id,
            executionPermitJti: committedReceipt.permit_jti,
            claimOperationId,
          };
        }
        return { claimed: false, reason: "EXECUTION_START_RESERVATION_CONFLICT" };
      }
      if (!preparedAttempt || preparedAttempt.status !== "PREPARED" ||
          preparedAttempt.request_digest !== requestDigest ||
          preparedAttempt.claim_operation_id !== claimOperationId) {
        return { claimed: false, reason: "EXECUTION_START_STALE" };
      }

      const preflightLeaseGeneration = preflight.lease?.leaseGeneration ?? 0;
      const observedLeaseGeneration = currentLease?.lease_generation ?? 0;
      const fenceStaleReservation = reason => {
        fencePreparedExecutionStartAttemptInTransaction(sql, preparedAttempt, {
          observedTaskRow: currentTaskRow,
          observedLease: currentLease,
          reason,
          nowMs: confirmedNowMs,
        });
        return { claimed: false, reason: "EXECUTION_START_STALE" };
      };

      if (!currentTaskRow || currentTaskRow.version !== preflight.taskVersion ||
          currentTaskRow.state !== preflight.taskStateColumn ||
          currentTaskRow.updated_at !== preflight.taskUpdatedAt ||
          currentTaskRow.task_json !== preflight.taskJson) {
        return fenceStaleReservation("TASK_SNAPSHOT_CHANGED");
      }
      if (!currentReceiptRow ||
          canonicalJson(taskAdmissionReceiptFromRow(currentReceiptRow)) !== preflight.admissionReceiptJson) {
        return fenceStaleReservation("ADMISSION_RECEIPT_CHANGED");
      }
      const sameLease = (!currentLease && !preflight.lease) ||
        (currentLease && preflight.lease &&
          currentLease.worker_id === preflight.lease.workerId &&
          currentLease.lease_generation === preflight.lease.leaseGeneration &&
          currentLease.lease_until === preflight.lease.leaseUntil &&
          currentLease.updated_at === preflight.lease.updatedAt &&
          (currentLease.start_reservation_id ?? null) === preflight.lease.startReservationId &&
          (currentLease.execution_permit_jti ?? null) === preflight.lease.executionPermitJti);
      if (!sameLease) return fenceStaleReservation("LEASE_SNAPSHOT_CHANGED");

      const currentFencedGeneration = Number(sql.exec(
        "SELECT COALESCE(MAX(lease_generation), 0) AS lease_generation " +
          "FROM orchestrator_execution_start_fence_events " +
          "WHERE tenant_id = ? AND project_id = ? AND task_id = ?",
        tenantId, projectId, preflight.taskId,
      ).one().lease_generation ?? 0);
      const actualGeneration = Math.max(currentLease?.lease_generation ?? 0, currentFencedGeneration) + 1;
      if (actualGeneration !== preflight.leaseGeneration) {
        return fenceStaleReservation("LEASE_GENERATION_CHANGED");
      }
      if (currentLease && currentLease.worker_id !== null && currentLease.lease_until > confirmedNowMs) {
        return { claimed: false, reason: "NO_TASK_AVAILABLE" };
      }
      if (currentLease && currentLease.worker_id !== null && currentLease.lease_until <= confirmedNowMs &&
          !preflight.reconciliationRequired) {
        return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
      }
      if (preflight.reconciliationRequired) {
        if (!hasReconciliationEvidence ||
            verifiedReconciliationEvidence.taskId !== preflight.taskId ||
            verifiedReconciliationEvidence.previousOwnerId !== currentLease?.worker_id ||
            verifiedReconciliationEvidence.priorGeneration !== currentLease?.lease_generation ||
            sql.exec(
              "SELECT 1 FROM orchestrator_consumed_reconciliation_evidence WHERE evidence_id = ?",
              verifiedReconciliationEvidence.evidenceId,
            ).toArray()[0]) {
          return { claimed: false, reason: "RECONCILIATION_REQUIRED" };
        }
      }

      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, confirmedNowMs);
      if (consumedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      if (preflight.reconciliationRequired) {
        sql.exec(
          "INSERT INTO orchestrator_consumed_reconciliation_evidence (evidence_id, evidence_hash, task_id, prior_generation, issuer, issued_at, expires_at, consumed_at, tenant_id, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          verifiedReconciliationEvidence.evidenceId,
          reconciliationEvidenceHash,
          verifiedReconciliationEvidence.taskId,
          verifiedReconciliationEvidence.priorGeneration,
          verifiedReconciliationEvidence.issuer,
          verifiedReconciliationEvidence.issuedAt,
          verifiedReconciliationEvidence.expiresAt,
          consumedNowMs,
          tenantId,
          projectId,
        );
      }

      sql.exec(
        "INSERT INTO orchestrator_execution_start_receipts (" +
          "start_reservation_id, permit_jti, task_id, tenant_id, project_id, principal_id, executor_id, " +
          "lease_generation, request_digest, permit_digest, issued_at, expires_at, consumed_at, claim_operation_id" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        startReservationId, verifiedPermit.jti, preflight.taskId, tenantId, projectId,
        preflight.admissionReceipt.principalId, workerId, preflight.leaseGeneration,
        requestDigest, permitDigest, verifiedPermit.issuedAt, verifiedPermit.expiresAt,
        consumedNowMs, claimOperationId,
      );
      if (currentLease) {
        sql.exec(
          "UPDATE orchestrator_execution_leases SET worker_id = ?, lease_generation = ?, lease_until = ?, updated_at = ?, start_reservation_id = ?, execution_permit_jti = ? " +
            "WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND lease_generation = ?",
          workerId, preflight.leaseGeneration, confirmedNowMs + leaseMs, confirmedNowMs,
          startReservationId, verifiedPermit.jti, preflight.taskId, tenantId, projectId, currentLease.lease_generation,
        );
      } else {
        sql.exec(
          "INSERT INTO orchestrator_execution_leases (task_id, worker_id, lease_generation, lease_until, updated_at, tenant_id, project_id, start_reservation_id, execution_permit_jti) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          preflight.taskId, workerId, preflight.leaseGeneration, confirmedNowMs + leaseMs, confirmedNowMs,
          tenantId, projectId, startReservationId, verifiedPermit.jti,
        );
      }
      syncClaimCandidateInTransaction(sql, preflight.taskId);
      transitionExecutionStartAttemptInTransaction(sql, startReservationId, "COMMITTED", confirmedNowMs);
      return {
        claimed: true,
        task: preflight.taskProjection,
        admissionReceipt: preflight.admissionReceipt,
        workerId,
        leaseGeneration: preflight.leaseGeneration,
        leaseUntil: confirmedNowMs + leaseMs,
        reconciliationRequired: preflight.reconciliationRequired,
        startReservationId,
        executionPermitJti: verifiedPermit.jti,
        claimOperationId,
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "advanceAgentRound", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { advanced: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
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
      const integrity = taskAdmissionIntegrityFromSql(sql, row, { taskId, tenantId, projectId });
      if (integrity.receiptCount === 0) return { advanced: false, reason: "TASK_ADMISSION_REQUIRED" };
      if (!integrity.valid) return { advanced: false, reason: "LEDGER_INTEGRITY_ERROR" };
      const current = integrity.task;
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
        "UPDATE orchestrator_tasks SET version = ?, task_json = ?, updated_at = ?, agent_round = ? WHERE task_id = ? AND tenant_id = ? AND project_id = ? AND version = ?",
        next.version, serializeBounded(next, "task"), now, nextRound, taskId, tenantId, projectId, expectedVersion,
      );
      const persisted = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!persisted || persisted.version !== next.version ||
          persisted.agent_round !== nextRound || persisted.task_json !== canonicalJson(next)) {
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "renewLease", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { renewed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const taskRow = sql.exec(
        "SELECT * FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        taskId, tenantId, projectId,
      ).toArray()[0];
      if (!taskRow) return { renewed: false, reason: "TASK_NOT_FOUND" };
      const integrity = taskAdmissionIntegrityFromSql(sql, taskRow, { taskId, tenantId, projectId });
      if (integrity.receiptCount === 0) return { renewed: false, reason: "TASK_ADMISSION_REQUIRED" };
      if (!integrity.valid) return { renewed: false, reason: "LEDGER_INTEGRITY_ERROR" };
      const task = integrity.task;
      if (!["SCHEDULED", "RUNNING", "VERIFYING"].includes(task.state)) {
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "releaseLease", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { released: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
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
      const integrity = taskAdmissionIntegrityFromSql(sql, taskRow, { taskId, tenantId, projectId });
      if (integrity.receiptCount === 0) return { released: false, reason: "TASK_ADMISSION_REQUIRED" };
      if (!integrity.valid) return { released: false, reason: "LEDGER_INTEGRITY_ERROR" };
      const current = integrity.task;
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, input.workerAssertion, {
        subject: input.workerId, role: "agent", operation: "enqueueOutbox", tenantId: input.tenantId, projectId: input.projectId, taskId: input.taskId, nowMs: now,
      });
    } catch {
      return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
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
      const taskRow = sql.exec(
        "SELECT task_id FROM orchestrator_tasks WHERE task_id = ? AND tenant_id = ? AND project_id = ?",
        input.taskId, input.tenantId, input.projectId,
      ).toArray()[0];
      if (!taskRow) return { enqueued: false, reason: "TASK_NOT_FOUND" };
      if (!hasTaskAdmissionReceipt(sql, {
        taskId: input.taskId, tenantId: input.tenantId, projectId: input.projectId,
      })) {
        return { enqueued: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { enqueued: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
      if (payloadRejectionReason) {
        return { enqueued: false, reason: payloadRejectionReason };
      }
      normalized.now = now;
      return enqueueOutboxInTransaction(sql, normalized);
    });
  }

  async claimOutbox({ workerId, workerAssertion, leaseMs, now } = {}) {
    identifier(workerId, "workerId");
    validLeaseMs(leaseMs);
    timestamp(now);
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "publisher", operation: "claimOutbox", nowMs: now,
      });
    } catch {
      return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec(
        "SELECT event.* FROM orchestrator_outbox_events AS event " +
          "INNER JOIN orchestrator_tasks AS task ON task.task_id = event.task_id " +
          "AND task.tenant_id = event.tenant_id AND task.project_id = event.project_id " +
          "INNER JOIN orchestrator_task_admission_receipts AS admission ON admission.task_id = task.task_id " +
          "AND admission.tenant_id = task.tenant_id AND admission.project_id = task.project_id " +
          "WHERE ((event.status = 'PENDING' AND event.retry_state != 'DEAD_LETTER' AND event.next_attempt_at <= ?) " +
          "OR (event.status = 'IN_PROGRESS' AND event.retry_state != 'DEAD_LETTER' AND event.lease_until <= ?)) " +
          "ORDER BY event.created_at LIMIT 1",
        now, now,
      ).toArray()[0];
      if (!row) return { claimed: false, reason: "NO_OUTBOX_AVAILABLE" };
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { claimed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "publisher", operation: "failOutbox", nowMs: now,
      });
    } catch {
      return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      if (!row || row.status !== "IN_PROGRESS" || row.lease_worker_id !== workerId ||
          row.lease_generation !== leaseGeneration || row.lease_until <= now) {
        return { failed: false, reason: "LEASE_FENCE_MISMATCH" };
      }
      if (!hasTaskAdmissionReceipt(sql, {
        taskId: row.task_id, tenantId: row.tenant_id, projectId: row.project_id,
      })) {
        return { failed: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { failed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "publisher", operation: "completeOutbox", nowMs: now,
      });
    } catch {
      return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
    }
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const effectiveNowMs = advanceLedgerClock(sql, now, "worker:" + workerId);
      if (effectiveNowMs === null) return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      now = effectiveNowMs;
      const row = sql.exec("SELECT * FROM orchestrator_outbox_events WHERE event_id = ?", eventId).toArray()[0];
      if (!row) return { completed: false, reason: "LEASE_FENCE_MISMATCH" };
      if (!hasTaskAdmissionReceipt(sql, {
        taskId: row.task_id, tenantId: row.tenant_id, projectId: row.project_id,
      })) {
        return { completed: false, reason: "TASK_ADMISSION_REQUIRED" };
      }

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
        const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
        if (consumedNowMs === null) {
          return { completed: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: consumerId, role: "consumer", operation: "recordOutboxReceipt",
        eventId, eventType, idempotencyKey, taskId, tenantId, projectId,
        leaseGeneration, createdAt, schemaVersion, envelopeSha256, nowMs: now,
      });
    } catch {
      return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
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
      if (!hasTaskAdmissionReceipt(sql, { taskId, tenantId, projectId })) {
        return { recorded: false, reason: "TASK_ADMISSION_REQUIRED" };
      }
      const consumedNowMs = consumeWorkerAssertion(sql, verifiedAssertion, now);
      if (consumedNowMs === null) {
        return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
      }
      now = consumedNowMs;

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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: archiverId, role: "consumer", operation: "recordOutboxDeadLetter", nowMs: now,
      });
    } catch {
      return { recorded: false, reason: "AUTHENTICATED_WORKER_REQUIRED" };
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
    let { assertion, assertionContext, command, bodySha256, provenance, now } = input;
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
        const taskTenantId = taskRow?.tenant_id ?? "__legacy__";
        const taskProjectId = taskRow?.project_id ?? "__legacy__";
        const taskIntegrity = taskRow
          ? taskAdmissionIntegrityFromSql(sql, taskRow, {
              taskId: command.taskId, tenantId: taskTenantId, projectId: taskProjectId,
            })
          : { valid: false, task: null, receiptCount: 0 };
        const currentTask = taskIntegrity.receiptCount > 0
          ? (taskIntegrity.valid ? taskIntegrity.task : null)
          : taskFromRow(taskRow);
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
        const taskHasAdmissionReceipt = taskIntegrity.receiptCount > 0;
        const conflictReason = taskRow && taskHasAdmissionReceipt && !taskIntegrity.valid
          ? "LEDGER_INTEGRITY_ERROR"
          : !currentTask ? "TASK_NOT_FOUND"
          : !transitionAllowed ? "ILLEGAL_OWNER_TRANSITION"
          : command.operation === "release" && !taskHasAdmissionReceipt ? "TASK_ADMISSION_REQUIRED"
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
    let verifiedAssertion;
    try {
      verifiedAssertion = await verifyWorkerAssertion(this.env?.LEDGER_WORKER_ASSERTION_KEYS, workerAssertion, {
        subject: workerId, role: "agent", operation: "appendAuditEvent", tenantId, projectId, taskId, nowMs: now,
      });
    } catch {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    if (!actor || typeof actor !== "object" || actor.id !== verifiedAssertion.subject || actor.role !== verifiedAssertion.role) {
      return { appended: false, reason: "AUTHENTICATED_ACTOR_REQUIRED" };
    }
    const actorId = verifiedAssertion.subject;
    const actorRole = verifiedAssertion.role;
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
