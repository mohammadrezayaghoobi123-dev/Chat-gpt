import { DurableObject } from "cloudflare:workers";
import { jsonError, isRecord, decodeBase64Url, encodeBase64Url, readJsonLimited, sha256Hex } from "../platform-admission-common.js";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import {
  admissionTextDigest,
  taskAdmissionDigest,
  taskAdmissionGrantDigest,
  taskAdmissionProofDigest,
  taskAdmissionRequestDigest,
} from "../orchestrator-admission.js";
import { createRuntimeCallerAssertion, runtimeRequestDigest } from "../orchestrator-runtime/caller-identity.js";

const MAX_JSON_BYTES = 16_384;
const MAX_BATCH_SIZE = 10;
const CLAIM_LEASE_MS = 60_000;
const MAX_ATTEMPTS = 8;
const MAX_RETRY_BACKOFF_MS = 5 * 60_000;
const INTAKE_WINDOW_MS = 60_000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INTENT_KEYS = Object.freeze([
  "idempotencyKey", "inputHash", "principalId", "projectId", "task", "tenantId",
]);
const TASK_KEYS = Object.freeze([
  "agentRound", "createdAt", "description", "executorId", "projectId", "state",
  "taskId", "tenantId", "title", "updatedAt", "version",
]);
const MAX_PENDING_INTENTS = 5_000;
const MAX_KEY_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

function parseGrantClaims(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 4 || parts[0] !== "ad1") throw new TypeError("Invalid Grant.");
  const payload = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(parts[2]));
  const claims = JSON.parse(payload);
  if (!isRecord(claims) || claims.iss !== "platform-admission-signer" ||
      !Number.isSafeInteger(claims.exp) || claims.exp < 1) throw new TypeError("Invalid Grant claims.");
  return claims;
}

function parseProofClaims(token, prefix) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 4 || parts[0] !== prefix) return null;
  try {
    const payload = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(parts[2]));
    const claims = JSON.parse(payload);
    return isRecord(claims) ? claims : null;
  } catch {
    return null;
  }
}

function parseProofExpiry(token, prefix) {
  const claims = parseProofClaims(token, prefix);
  return Number.isSafeInteger(claims?.exp) ? claims.exp : 0;
}

function validateIntent(input) {
  if (!isRecord(input) ||
      Object.keys(input).length !== INTENT_KEYS.length ||
      Object.keys(input).some(key => !INTENT_KEYS.includes(key))) {
    throw Object.assign(new Error("Intent schema is invalid."), { status: 400 });
  }
  for (const key of ["principalId", "tenantId", "projectId"]) {
    if (typeof input[key] !== "string" || !IDENTIFIER.test(input[key])) {
      throw Object.assign(new Error("Intent identity is invalid."), { status: 400 });
    }
  }
  if (typeof input.idempotencyKey !== "string" || !IDENTIFIER.test(input.idempotencyKey) ||
      typeof input.inputHash !== "string" || !SHA256.test(input.inputHash) ||
      !isRecord(input.task) ||
      Object.keys(input.task).length !== TASK_KEYS.length ||
      Object.keys(input.task).some(key => !TASK_KEYS.includes(key)) ||
      input.task.tenantId !== input.tenantId ||
      input.task.projectId !== input.projectId ||
      typeof input.task.taskId !== "string" || !IDENTIFIER.test(input.task.taskId) ||
      input.task.state !== "RECEIVED" || input.task.version !== 1 ||
      input.task.executorId !== "unassigned" || input.task.agentRound !== 0 ||
      !Number.isSafeInteger(input.task.createdAt) || input.task.createdAt < 1 ||
      !Number.isSafeInteger(input.task.updatedAt) || input.task.updatedAt < input.task.createdAt ||
      typeof input.task.title !== "string" || !input.task.title.trim() || input.task.title.length > 160 ||
      typeof input.task.description !== "string" || !input.task.description.trim() || input.task.description.length > 10_000) {
    throw Object.assign(new Error("Intent task scope or initial lifecycle state is invalid."), { status: 400 });
  }
}

function validateSchedulerSigningConfig(env, nowMs = Date.now()) {
  let privateKeys;
  let statuses;
  try {
    privateKeys = JSON.parse(env?.PLATFORM_ADMISSION_SCHEDULER_PRIVATE_KEYS);
    statuses = JSON.parse(env?.PLATFORM_ADMISSION_SCHEDULER_KEY_STATUS);
  } catch {
    throw new Error("Scheduler signing configuration is unavailable.");
  }
  const activeKid = env?.PLATFORM_ADMISSION_SCHEDULER_ACTIVE_KID;
  if (!isRecord(privateKeys) || !isRecord(statuses) ||
      Object.keys(privateKeys).length !== 1 ||
      Object.keys(statuses).length < 1 || Object.keys(statuses).length > 4 ||
      !KEY_ID.test(activeKid ?? "") ||
      Object.keys(privateKeys)[0] !== activeKid ||
      statuses[activeKid]?.status !== "active" ||
      Object.keys(statuses).filter(kid => statuses[kid]?.status === "active").length !== 1 ||
      Object.entries(statuses).some(([kid, status]) =>
        !KEY_ID.test(kid) ||
        !isRecord(status) ||
        (status.status === "active" && Object.keys(status).length !== 1) ||
        (status.status === "verify_only" &&
          (Object.keys(status).length !== 2 ||
           !Number.isSafeInteger(status.verifyOnlyUntil) ||
           status.verifyOnlyUntil <= 0 ||
           status.verifyOnlyUntil > nowMs + MAX_KEY_GRACE_MS)) ||
        (status.status === "revoked" &&
          (Object.keys(status).length !== 2 ||
           !Number.isSafeInteger(status.revokedAt) ||
           status.revokedAt <= 0)) ||
        !["active", "verify_only", "revoked"].includes(status.status))) {
    throw new Error("Scheduler signing key policy is invalid.");
  }
  const privateJwk = privateKeys[activeKid];
  if (!isRecord(privateJwk) || privateJwk.kty !== "OKP" ||
      privateJwk.crv !== "Ed25519" ||
      typeof privateJwk.x !== "string" || typeof privateJwk.d !== "string") {
    throw new Error("Scheduler signing key is invalid.");
  }
  return { activeKid, privateJwk };
}

/**
 * This function is called only by the scheduled() execution path below.
 * It is intentionally not called by fetch() or exported as an HTTP action.
 */
async function createPlatformSchedulerAssertion(env, expected, nowMs) {
  const { activeKid, privateJwk } = validateSchedulerSigningConfig(env, nowMs);
  const requestDigest = await taskAdmissionRequestDigest(expected);
  const issuedAt = Math.floor(nowMs / 1000);
  const claims = {
    v: 1,
    iss: "platform-scheduler",
    aud: "platform-admission-signer",
    sub: "orchestrator-scheduler",
    operation: "issueTaskAdmission",
    tenantId: expected.tenantId,
    projectId: expected.projectId,
    taskId: expected.taskId,
    admissionId: expected.admissionId,
    requestDigest,
    jti: "scheduler-proof-" + crypto.randomUUID(),
    iat: issuedAt,
    exp: issuedAt + 120,
  };
  const key = await crypto.subtle.importKey("jwk", privateJwk, { name: "Ed25519" }, false, ["sign"]);
  const payload = encodeBase64Url(new TextEncoder().encode(canonicalJson(claims)));
  const signingInput = "psa1." + activeKid + "." + payload;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(signingInput),
  ));
  return signingInput + "." + encodeBase64Url(signature);
}

function validateQueueBinding(binding) {
  return binding && typeof binding.idFromName === "function" &&
    typeof binding.get === "function";
}

export function validateAdmissionCompletionEvidence(result) {
  if (!isRecord(result) ||
      result.evidenceVersion !== 1 ||
      !IDENTIFIER.test(result.taskId ?? "") || !IDENTIFIER.test(result.tenantId ?? "") ||
      !IDENTIFIER.test(result.projectId ?? "") || !IDENTIFIER.test(result.admissionId ?? "") ||
      !SHA256.test(result.admissionReceiptDigest ?? "") ||
      !SHA256.test(result.outboxEventDigest ?? "") ||
      typeof result.created !== "boolean" || typeof result.replay !== "boolean" ||
      result.created === result.replay) {
    throw new TypeError("Intent completion requires validated immutable Ledger evidence.");
  }
  return result;
}

export class AdmissionIntentQueue extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_admission_intents (" +
      "intent_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, " +
      "task_id TEXT NOT NULL, principal_id TEXT NOT NULL, idempotency_digest TEXT NOT NULL, " +
      "idempotency_key TEXT NOT NULL, input_hash TEXT NOT NULL, payload_digest TEXT NOT NULL, " +
      "task_json TEXT NOT NULL, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, " +
      "lease_token TEXT, lease_until_ms INTEGER, admission_id TEXT, expected_json TEXT, " +
      "scheduler_assertion TEXT, directory_receipt TEXT, grant_token TEXT, grant_expires_at INTEGER, " +
      "result_json TEXT, admission_receipt_digest TEXT, outbox_event_digest TEXT, " +
      "last_error_code TEXT, next_attempt_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, " +
      "UNIQUE(tenant_id, project_id, idempotency_digest), UNIQUE(tenant_id, project_id, task_id))",
    );
    const intentColumns = new Set(sql.exec("PRAGMA table_info(platform_admission_intents)").toArray().map(row => row.name));
    if (!intentColumns.has("admission_receipt_digest")) sql.exec("ALTER TABLE platform_admission_intents ADD COLUMN admission_receipt_digest TEXT");
    if (!intentColumns.has("outbox_event_digest")) sql.exec("ALTER TABLE platform_admission_intents ADD COLUMN outbox_event_digest TEXT");
    if (!intentColumns.has("grant_issue_request_digest")) {
      sql.exec(
        "ALTER TABLE platform_admission_intents ADD COLUMN grant_issue_request_digest TEXT " +
        "CHECK(grant_issue_request_digest IS NULL OR grant_issue_request_digest='NOT_STARTED' OR " +
        "(length(grant_issue_request_digest)=64 AND grant_issue_request_digest NOT GLOB '*[^0-9a-f]*'))",
      );
    }
    const queueSchema = sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='platform_admission_intents'",
    ).toArray()[0]?.sql ?? "";
    if (!queueSchema.includes(
      "grant_issue_request_digest TEXT CHECK(grant_issue_request_digest IS NULL OR grant_issue_request_digest='NOT_STARTED' OR (length(grant_issue_request_digest)=64 AND grant_issue_request_digest NOT GLOB '*[^0-9a-f]*'))",
    )) {
      throw new Error("Admission Intent Queue grant-issue marker schema is corrupt.");
    }
    sql.exec("CREATE TRIGGER IF NOT EXISTS platform_admission_completed_evidence_no_update " +
      "BEFORE UPDATE OF result_json, admission_receipt_digest, outbox_event_digest ON platform_admission_intents " +
      "WHEN OLD.status='COMPLETED' AND (NEW.result_json IS NOT OLD.result_json OR " +
      "NEW.admission_receipt_digest IS NOT OLD.admission_receipt_digest OR " +
      "NEW.outbox_event_digest IS NOT OLD.outbox_event_digest) " +
      "BEGIN SELECT RAISE(ABORT, 'PLATFORM_ADMISSION_COMPLETION_EVIDENCE_IMMUTABLE'); END");
    sql.exec("CREATE TRIGGER IF NOT EXISTS platform_admission_completed_evidence_no_delete " +
      "BEFORE DELETE ON platform_admission_intents WHEN OLD.status='COMPLETED' " +
      "BEGIN SELECT RAISE(ABORT, 'PLATFORM_ADMISSION_COMPLETION_EVIDENCE_IMMUTABLE'); END");
    sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_platform_admission_intents_claim " +
      "ON platform_admission_intents(status, lease_until_ms, created_at)",
    );
  }

  async enqueueIntent(input) {
    validateIntent(input);
    const calculatedInputHash = await sha256Hex(canonicalJson({
      version: 1,
      principalId: input.principalId,
      idempotencyKey: input.idempotencyKey,
      task: {
        taskId: input.task.taskId,
        tenantId: input.task.tenantId,
        projectId: input.task.projectId,
        state: input.task.state,
        version: input.task.version,
        executorId: input.task.executorId,
        agentRound: input.task.agentRound,
        title: input.task.title,
        description: input.task.description,
      },
    }));
    if (calculatedInputHash !== input.inputHash) {
      return { accepted: false, conflict: true, reason: "INTENT_INPUT_DIGEST_MISMATCH" };
    }
    const idempotencyDigest = await admissionTextDigest(input.idempotencyKey);
    const payloadDigest = await sha256Canonical({
      principalId: input.principalId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      taskId: input.task.taskId,
      idempotencyKeyDigest: idempotencyDigest,
      inputHash: input.inputHash,
    });
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const existing = sql.exec(
        "SELECT intent_id, payload_digest, status FROM platform_admission_intents " +
        "WHERE tenant_id=? AND project_id=? AND idempotency_digest=?",
        input.tenantId, input.projectId, idempotencyDigest,
      ).toArray()[0];
      if (existing) {
        if (existing.payload_digest !== payloadDigest) {
          return { accepted: false, conflict: true, reason: "INTENT_IDEMPOTENCY_CONFLICT" };
        }
        return { accepted: true, replayed: true, intentId: existing.intent_id, status: existing.status };
      }
      const existingTask = sql.exec(
        "SELECT intent_id FROM platform_admission_intents WHERE tenant_id=? AND project_id=? AND task_id=?",
        input.tenantId, input.projectId, input.task.taskId,
      ).toArray()[0];
      if (existingTask) {
        return { accepted: false, conflict: true, reason: "INTENT_TASK_ID_ALREADY_EXISTS" };
      }
      const pendingCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM platform_admission_intents WHERE status IN ('PENDING','PROCESSING')",
      ).one().count);
      if (!Number.isSafeInteger(pendingCount) || pendingCount >= MAX_PENDING_INTENTS) {
        return { accepted: false, busy: true, reason: "INTENT_QUEUE_CAPACITY_REACHED" };
      }
      const intentId = crypto.randomUUID();
      sql.exec(
        "INSERT INTO platform_admission_intents (" +
        "intent_id, tenant_id, project_id, task_id, principal_id, idempotency_digest, " +
        "idempotency_key, input_hash, payload_digest, task_json, status, attempt_count, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)",
        intentId, input.tenantId, input.projectId, input.task.taskId, input.principalId,
        idempotencyDigest, input.idempotencyKey, input.inputHash, payloadDigest,
        canonicalJson(input.task), now, now,
      );
      return { accepted: true, replayed: false, intentId, status: "PENDING" };
    });
  }

  claimBatch(nowMs, limit = MAX_BATCH_SIZE, leaseMs = CLAIM_LEASE_MS) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 1 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 300_000) {
      throw new TypeError("Invalid queue claim parameters.");
    }
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        "UPDATE platform_admission_intents SET status='BLOCKED', lease_token=NULL, lease_until_ms=NULL, " +
        "last_error_code='SCHEDULER_ATTEMPTS_EXHAUSTED', next_attempt_ms=0, admission_id=NULL, " +
        "expected_json=NULL, scheduler_assertion=NULL, directory_receipt=NULL, grant_token=NULL, " +
        "grant_expires_at=NULL, updated_at=? " +
        "WHERE status='PROCESSING' AND lease_until_ms <= ? AND attempt_count >= ?",
        nowMs, nowMs, MAX_ATTEMPTS,
      );
      const rows = sql.exec(
        "SELECT * FROM platform_admission_intents WHERE " +
        "(status='PENDING' AND next_attempt_ms <= ?) OR " +
        "(status='PROCESSING' AND lease_until_ms <= ? AND attempt_count < ?) " +
        "ORDER BY created_at, intent_id LIMIT ?",
        nowMs, nowMs, MAX_ATTEMPTS, limit,
      ).toArray();
      return rows.map(row => {
        const leaseToken = crypto.randomUUID();
        const leaseUntilMs = nowMs + leaseMs;
        sql.exec(
          "UPDATE platform_admission_intents SET status='PROCESSING', attempt_count=attempt_count+1, " +
          "lease_token=?, lease_until_ms=?, updated_at=? WHERE intent_id=?",
          leaseToken, leaseUntilMs, nowMs, row.intent_id,
        );
        return {
          intentId: row.intent_id,
          tenantId: row.tenant_id,
          projectId: row.project_id,
          taskId: row.task_id,
          principalId: row.principal_id,
          idempotencyKey: row.idempotency_key,
          inputHash: row.input_hash,
          task: JSON.parse(row.task_json),
          attempt: row.attempt_count + 1,
          leaseToken,
          admissionId: row.admission_id,
          expected: row.expected_json ? JSON.parse(row.expected_json) : null,
          schedulerAssertion: row.scheduler_assertion,
          directoryReceipt: row.directory_receipt,
          grant: row.grant_token,
          grantExpiresAt: row.grant_expires_at,
          grantIssueRequestDigest: row.grant_issue_request_digest,
        };
      });
    });
  }

  storeDirectoryProof(intentId, leaseToken, { admissionId, expected, schedulerAssertion, directoryReceipt }) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) ||
        !IDENTIFIER.test(admissionId) || !isRecord(expected) ||
        typeof schedulerAssertion !== "string" || schedulerAssertion.length > 4096 ||
        typeof directoryReceipt !== "string" || directoryReceipt.length > 4096) {
      throw new TypeError("Invalid Directory proof progress.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const result = sql.exec(
        "UPDATE platform_admission_intents SET admission_id=?, expected_json=?, scheduler_assertion=?, " +
        "directory_receipt=?, grant_token=NULL, grant_expires_at=NULL, grant_issue_request_digest='NOT_STARTED', updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=?",
        admissionId, canonicalJson(expected), schedulerAssertion, directoryReceipt, now, intentId, leaseToken,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  markGrantIssueStarted(intentId, leaseToken, requestDigest) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) || !SHA256.test(requestDigest ?? "")) {
      throw new TypeError("Invalid Grant issue-attempt marker.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const result = sql.exec(
        "UPDATE platform_admission_intents SET grant_issue_request_digest=?, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? " +
        "AND directory_receipt IS NOT NULL AND grant_token IS NULL " +
        "AND (grant_issue_request_digest IS NULL OR grant_issue_request_digest='NOT_STARTED' OR grant_issue_request_digest=?)",
        requestDigest, now, intentId, leaseToken, requestDigest,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  storeGrant(intentId, leaseToken, grant, expiresAt, requestDigest) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) ||
        typeof grant !== "string" || grant.length > 4096 ||
        !Number.isSafeInteger(expiresAt) || expiresAt < 1 ||
        !SHA256.test(requestDigest ?? "")) {
      throw new TypeError("Invalid Grant progress.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const result = sql.exec(
        "UPDATE platform_admission_intents SET grant_token=?, grant_expires_at=?, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND directory_receipt IS NOT NULL " +
        "AND grant_issue_request_digest=?",
        grant, expiresAt, now, intentId, leaseToken, requestDigest,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  complete(intentId, leaseToken, result) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken)) {
      throw new TypeError("Invalid intent completion identity.");
    }
    validateAdmissionCompletionEvidence(result);
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        "UPDATE platform_admission_intents SET status='COMPLETED', result_json=?, " +
        "admission_receipt_digest=?, outbox_event_digest=?, lease_token=NULL, " +
        "lease_until_ms=NULL, last_error_code=NULL, expected_json=NULL, scheduler_assertion=NULL, " +
        "directory_receipt=NULL, grant_token=NULL, grant_expires_at=NULL, grant_issue_request_digest=NULL, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms>? " +
        "AND task_id=? AND tenant_id=? AND project_id=? AND admission_id=?",
        canonicalJson(result), result.admissionReceiptDigest, result.outboxEventDigest,
        now, intentId, leaseToken, now, result.taskId, result.tenantId, result.projectId, result.admissionId,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  release(intentId, leaseToken, { retryable = true, code = "SCHEDULER_RETRY", clearProofs = false } = {}) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) || !IDENTIFIER.test(code)) {
      throw new TypeError("Invalid intent release.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const current = sql.exec(
        "SELECT attempt_count FROM platform_admission_intents " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=?",
        intentId, leaseToken,
      ).toArray()[0];
      if (!current) return false;
      const shouldRetry = retryable && current.attempt_count < MAX_ATTEMPTS;
      const nextAttemptMs = shouldRetry
        ? now + Math.min(MAX_RETRY_BACKOFF_MS, 1000 * (2 ** Math.max(0, current.attempt_count - 1)))
        : 0;
      const update = sql.exec(
        "UPDATE platform_admission_intents SET status=?, lease_token=NULL, lease_until_ms=NULL, " +
        "last_error_code=?, next_attempt_ms=?, " +
        "admission_id=CASE WHEN ? THEN NULL ELSE admission_id END, " +
        "expected_json=CASE WHEN ? THEN NULL ELSE expected_json END, " +
        "scheduler_assertion=CASE WHEN ? THEN NULL ELSE scheduler_assertion END, " +
        "directory_receipt=CASE WHEN ? THEN NULL ELSE directory_receipt END, " +
        "grant_token=CASE WHEN ? THEN NULL ELSE grant_token END, " +
        "grant_expires_at=CASE WHEN ? THEN NULL ELSE grant_expires_at END, " +
        "grant_issue_request_digest=CASE WHEN ? THEN NULL ELSE grant_issue_request_digest END, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=?",
        shouldRetry ? "PENDING" : "BLOCKED", code, nextAttemptMs,
        clearProofs ? 1 : 0, clearProofs ? 1 : 0, clearProofs ? 1 : 0,
        clearProofs ? 1 : 0, clearProofs ? 1 : 0, clearProofs ? 1 : 0,
        clearProofs ? 1 : 0,
        now, intentId, leaseToken,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }
}

async function verifyIntake(request, body, env) {
  const secret = env?.PLATFORM_ADMISSION_INTAKE_SECRET;
  const timestamp = request.headers.get("x-platform-admission-intake-timestamp");
  const nonce = request.headers.get("x-platform-admission-intake-nonce");
  const signature = request.headers.get("x-platform-admission-intake-signature");
  if (typeof secret !== "string" || secret.length < 32 || secret.length > 512 ||
      typeof timestamp !== "string" || !/^[1-9][0-9]{9,12}$/.test(timestamp) ||
      typeof nonce !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(nonce) ||
      typeof signature !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
  const timestampMs = Number(timestamp);
  if (!Number.isSafeInteger(timestampMs) || Math.abs(Date.now() - timestampMs) > INTAKE_WINDOW_MS) return false;
  const digest = await sha256Hex(canonicalJson(body.intent));
  const message = "POST\n/internal/v1/intents\n" + timestamp + "\n" + nonce + "\n" + digest;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  return crypto.subtle.verify(
    "HMAC", key, decodeBase64Url(signature, 32), new TextEncoder().encode(message),
  );
}

function queueStub(env) {
  if (!validateQueueBinding(env?.ADMISSION_INTENT_QUEUE)) {
    throw new Error("Admission Intent Queue is not configured.");
  }
  return env.ADMISSION_INTENT_QUEUE.get(
    env.ADMISSION_INTENT_QUEUE.idFromName("platform-admission-intent-global-v1"),
  );
}

async function validateLedgerAdmissionResult(result, intent, expected, grant) {
  if (!isRecord(result) || typeof result.created !== "boolean" ||
      typeof result.replay !== "boolean" || result.created === result.replay ||
      !isRecord(result.task) || canonicalJson(result.task) !== canonicalJson(intent.task)) {
    throw new Error("Ledger Task result is incomplete or inconsistent.");
  }
  const receipt = result.admissionReceipt;
  const outbox = result.outbox;
  if (!isRecord(receipt) || !isRecord(outbox) || !isRecord(outbox.event)) {
    throw new Error("Ledger Admission Receipt or Outbox Event is missing.");
  }
  const grantDigest = await taskAdmissionGrantDigest(grant);
  const taskDigest = await taskAdmissionDigest(intent.task);
  const idempotencyKeyDigest = await admissionTextDigest(intent.idempotencyKey);
  const receiptBindings = {
    admissionId: expected.admissionId, taskId: intent.taskId,
    tenantId: intent.tenantId, projectId: intent.projectId,
    principalId: intent.principalId, action: expected.action,
    resourceDigest: expected.resourceDigest, taskDigest,
    idempotencyKeyDigest, inputHash: intent.inputHash,
    membershipId: expected.membershipId, membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch, policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    grantDigest,
  };
  for (const [key, value] of Object.entries(receiptBindings)) {
    if (receipt[key] !== value) throw new Error("Ledger Admission Receipt binding mismatch: " + key);
  }
  const grantClaims = parseGrantClaims(grant);
  const grantKeyId = grant.split(".")[1];
  if (!IDENTIFIER.test(receipt.jti ?? "") || !KEY_ID.test(receipt.keyId ?? "") ||
      !Number.isSafeInteger(receipt.issuedAt) || receipt.issuedAt < 1 ||
      !Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt <= receipt.issuedAt ||
      !Number.isSafeInteger(receipt.createdAt) || receipt.createdAt < 1 ||
      receipt.jti !== grantClaims.jti || receipt.issuedAt !== grantClaims.iat ||
      receipt.expiresAt !== grantClaims.exp || receipt.keyId !== grantKeyId) {
    throw new Error("Ledger Admission Receipt metadata is invalid.");
  }
  if ((result.created && (outbox.enqueued !== true || outbox.replay === true)) ||
      (result.replay && (outbox.replay !== true || outbox.enqueued === true))) {
    throw new Error("Ledger Outbox persistence mode does not match Task creation/replay.");
  }
  const event = outbox.event;
  const outboxIdempotency = "task.admitted:" + grantDigest;
  const expectedOutboxKey = "tp1:" + intent.tenantId.length + ":" + intent.tenantId +
    ":" + intent.projectId.length + ":" + intent.projectId +
    ":" + outboxIdempotency.length + ":" + outboxIdempotency;
  const expectedPayload = {
    admissionId: expected.admissionId, tenantId: intent.tenantId,
    projectId: intent.projectId, taskId: intent.taskId,
    principalId: intent.principalId, taskDigest,
    action: expected.action, resourceDigest: expected.resourceDigest,
    idempotencyKeyDigest, inputHash: intent.inputHash,
    membershipId: expected.membershipId, membershipVersion: expected.membershipVersion,
    policyScopeEpoch: expected.policyScopeEpoch, policyRuleVersion: expected.policyRuleVersion,
    policyRuleResourceDigest: expected.policyRuleResourceDigest,
    policyDecisionId: expected.policyDecisionId,
    ...(expected.registryLinkageDigest !== undefined
      ? { registryLinkageDigest: expected.registryLinkageDigest }
      : {}),
    grantDigest,
  };
  if (event.eventId !== "task-admitted-" + grantDigest.slice(0, 40) ||
      event.idempotencyKey !== expectedOutboxKey || event.taskId !== intent.taskId ||
      event.tenantId !== intent.tenantId || event.projectId !== intent.projectId ||
      event.eventType !== "task.admitted" ||
      canonicalJson(event.payload) !== canonicalJson(expectedPayload)) {
    throw new Error("Ledger Outbox Event binding mismatch.");
  }
  return {
    admissionReceiptDigest: await sha256Hex(canonicalJson(receipt)),
    outboxEventDigest: await sha256Hex(canonicalJson(event)),
  };
}

async function buildAdmissionExpected(intent, admissionId) {
  const taskDigest = await taskAdmissionDigest(intent.task);
  const idempotencyKeyDigest = await admissionTextDigest(intent.idempotencyKey);
  const resourceDigest = await sha256Canonical({
    taskId: intent.taskId,
    taskDigest,
    inputHash: intent.inputHash,
  });
  return {
    principalId: intent.principalId,
    tenantId: intent.tenantId,
    projectId: intent.projectId,
    taskId: intent.taskId,
    taskDigest,
    action: "task.create",
    resourceDigest,
    idempotencyKeyDigest,
    inputHash: intent.inputHash,
    admissionId,
  };
}

export async function callOrchestratorRuntime(env, operation, input) {
  const binding = env?.ORCHESTRATOR_RUNTIME;
  if (!binding || typeof binding.fetch !== "function") {
    throw Object.assign(new Error("Orchestrator Runtime binding is unavailable."), {
      code: "ORCHESTRATOR_RUNTIME_UNAVAILABLE",
      retryable: true,
    });
  }
  const keySet = env.ORCHESTRATOR_CALLER_ASSERTION_KEYS;
  const activeKid = env.ORCHESTRATOR_CALLER_ASSERTION_ACTIVE_KID;
  if (typeof keySet !== "string" || keySet.length < 1 ||
      typeof activeKid !== "string" || !KEY_ID.test(activeKid)) {
    throw Object.assign(new Error("Runtime caller assertion signing is unavailable."), {
      code: "ORCHESTRATOR_RUNTIME_AUTHENTICATION_UNAVAILABLE",
      retryable: true,
    });
  }
  const body = { operation, input };
  let assertion;
  try {
    const requestSha256 = await runtimeRequestDigest(body);
    assertion = await createRuntimeCallerAssertion(keySet, activeKid, {
      principalId: "orchestrator-scheduler",
      role: "scheduler",
      operation,
      requestSha256,
      nowMs: Date.now(),
    });
  } catch {
    throw Object.assign(new Error("Runtime caller assertion could not be created."), {
      code: "ORCHESTRATOR_RUNTIME_AUTHENTICATION_UNAVAILABLE",
      retryable: true,
    });
  }

  let response;
  try {
    response = await binding.fetch(new Request("https://orchestrator-runtime.internal/internal/v1/ledger", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orchestrator-protocol": "1",
        "x-orchestrator-caller-assertion": assertion,
      },
      body: JSON.stringify(body),
    }));
  } catch {
    throw Object.assign(new Error("Orchestrator Runtime response is unknown."), {
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw Object.assign(new Error("Orchestrator Runtime response is not valid JSON."), {
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
  }
  if (!response.ok || !isRecord(payload) ||
      !Object.prototype.hasOwnProperty.call(payload, "result")) {
    throw Object.assign(new Error("Orchestrator Runtime did not return an authoritative result."), {
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
  }
  return payload.result;
}

async function prepareRegistryClaimForAdmission(intent, env) {
  return callOrchestratorRuntime(env, "prepareRegistryClaimForAdmission", {
    tenantId: intent.tenantId,
    projectId: intent.projectId,
    taskId: intent.taskId,
  });
}

function registryAdmissionFromClaim(result, intent, env) {
  if (!isRecord(result) || typeof result.registryRequired !== "boolean") {
    throw new TypeError("Ledger Registry claim response is invalid.");
  }
  if (!result.registryRequired) {
    if (result.claimed !== false || result.reason !== "REGISTRY_OPERATION_NOT_REQUIRED") {
      throw new TypeError("Ledger Registry no-op response is not authoritative.");
    }
    return null;
  }
  if (result.claimed !== true || result.status === "RECONCILIATION_REQUIRED") {
    throw Object.assign(new Error("Registry claim is not confirmed."), {
      code: typeof result.reason === "string" ? result.reason : "REGISTRY_CLAIM_NOT_CONFIRMED",
    });
  }
  const operation = result.registryOperation;
  const operationKeys = new Set([
    "tenantId", "projectId", "taskId", "environment", "operationType",
    "schedulerNamespace", "operationId", "outboxId", "attemptNumber", "requestDigest",
  ]);
  if (!isRecord(operation) || Object.keys(operation).length !== operationKeys.size ||
      Object.keys(operation).some(key => !operationKeys.has(key)) ||
      operation.tenantId !== intent.tenantId || operation.projectId !== intent.projectId ||
      operation.taskId !== intent.taskId ||
      !["staging", "production"].includes(operation.environment) ||
      operation.operationType !== "execution_start" ||
      !IDENTIFIER.test(operation.schedulerNamespace ?? "") ||
      !IDENTIFIER.test(operation.operationId ?? "") ||
      !IDENTIFIER.test(operation.outboxId ?? "") ||
      !Number.isSafeInteger(operation.attemptNumber) ||
      operation.attemptNumber < 1 || operation.attemptNumber > 8 ||
      !SHA256.test(operation.requestDigest ?? "") ||
      !IDENTIFIER.test(result.claimRequestId ?? "") ||
      !IDENTIFIER.test(result.claimAssertionJti ?? "") ||
      !IDENTIFIER.test(result.claimEventId ?? "") ||
      !Number.isSafeInteger(result.claimGeneration) || result.claimGeneration < 1 ||
      !Number.isSafeInteger(result.leaseUntil) || result.leaseUntil <= Date.now()) {
    throw new TypeError("Ledger Registry claim evidence is incomplete or out of scope.");
  }
  return {
    operation,
    claimRequestId: result.claimRequestId,
    claimAssertionJti: result.claimAssertionJti,
    claimGeneration: result.claimGeneration,
    claimEventId: result.claimEventId,
    leaseUntil: result.leaseUntil,
    registryAdmission: {
      operationId: operation.operationId,
      outboxId: operation.outboxId,
      attemptNumber: operation.attemptNumber,
      requestDigest: operation.requestDigest,
    },
  };
}

async function postDirectoryAdmissionRoute(binding, pathname, body) {
  const response = await binding.fetch(new Request(
    "https://directory-signer.internal" + pathname,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  ));
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(new Error("Directory Policy Signer rejected the admission request."), {
      status: response.status,
      code: result?.error?.code ?? "DIRECTORY_POLICY_SIGNER_REJECTED",
    });
  }
  return result;
}

function validateRegistryPreparation(result, expected, claim) {
  if (!isRecord(result) || result.prepared !== true ||
      result.admissionId !== expected.admissionId ||
      result.tenantId !== claim.operation.tenantId ||
      result.operationId !== claim.operation.operationId ||
      result.outboxId !== claim.operation.outboxId ||
      result.attemptNumber !== claim.operation.attemptNumber ||
      !SHA256.test(result.registryAcceptanceReceiptDigest ?? "") ||
      !SHA256.test(result.registryLinkageDigest ?? "") ||
      result.claimGeneration !== claim.claimGeneration ||
      result.claimLeaseUntil !== claim.leaseUntil ||
      result.claimLeaseUntil <= Date.now()) {
    throw Object.assign(new Error("Directory Registry preparation evidence is invalid."), {
      status: 409,
      code: "REGISTRY_PREPARATION_EVIDENCE_INVALID",
    });
  }
  return result;
}

function validateRegistryReservation(result, expected, claim, prepared) {
  if (!isRecord(result) || result.reserved !== true ||
      typeof result.replay !== "boolean" ||
      result.admissionId !== expected.admissionId ||
      result.tenantId !== claim.operation.tenantId ||
      result.operationId !== claim.operation.operationId ||
      result.outboxId !== claim.operation.outboxId ||
      result.attemptNumber !== claim.operation.attemptNumber ||
      result.registryAcceptanceReceiptDigest !== prepared.registryAcceptanceReceiptDigest ||
      result.registryLinkageDigest !== prepared.registryLinkageDigest ||
      result.claimGeneration !== claim.claimGeneration ||
      !KEY_ID.test(result.keyId ?? "") ||
      !Number.isSafeInteger(result.keysetVersion) || result.keysetVersion < 1) {
    throw Object.assign(new Error("Directory Registry reservation evidence is invalid."), {
      status: 409,
      code: "REGISTRY_RESERVATION_EVIDENCE_INVALID",
    });
  }
}

function validateDirectoryAuthorization(result) {
  if (!isRecord(result) ||
      typeof result.directoryReceipt !== "string" || result.directoryReceipt.length < 1 ||
      result.directoryReceipt.length > 4096 ||
      !SHA256.test(result.directoryReceiptDigest ?? "") ||
      !IDENTIFIER.test(result.membershipId ?? "") ||
      !Number.isSafeInteger(result.membershipVersion) || result.membershipVersion < 1 ||
      !Number.isSafeInteger(result.policyScopeEpoch) || result.policyScopeEpoch < 0 ||
      !Number.isSafeInteger(result.policyRuleVersion) || result.policyRuleVersion < 1 ||
      typeof result.policyRuleResourceDigest !== "string" ||
      !IDENTIFIER.test(result.policyDecisionId ?? "") ||
      !Number.isSafeInteger(result.expiresAt) ||
      result.expiresAt <= Math.floor(Date.now() / 1000) + 10) {
    throw Object.assign(new Error("Directory authorization response is invalid."), {
      status: 409,
      code: "DIRECTORY_AUTHORIZATION_EVIDENCE_INVALID",
    });
  }
}

async function verifyStoredAdmissionProofs(intent, expected, schedulerAssertion, directoryReceipt) {
  if (!isRecord(expected) || typeof schedulerAssertion !== "string" ||
      typeof directoryReceipt !== "string" || !IDENTIFIER.test(expected.admissionId ?? "") ||
      (intent.admissionId !== undefined && intent.admissionId !== null &&
       intent.admissionId !== expected.admissionId)) {
    return { valid: false, reason: "malformed" };
  }
  let baseExpected;
  try {
    baseExpected = await buildAdmissionExpected(intent, expected.admissionId);
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const expectedKeys = new Set([
    ...Object.keys(baseExpected),
    "membershipId",
    "membershipVersion",
    "policyScopeEpoch",
    "policyRuleVersion",
    "policyRuleResourceDigest",
    "policyDecisionId",
    "expiresAt",
  ]);
  if (expected.registryLinkageDigest !== undefined) expectedKeys.add("registryLinkageDigest");
  if (expected.admissionMode !== undefined) expectedKeys.add("admissionMode");
  if (expected.admissionMode !== undefined && expected.admissionMode !== "scheduler_registry") {
    return { valid: false, reason: "malformed" };
  }
  const actualKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.size || actualKeys.some(key => !expectedKeys.has(key)) ||
      Object.entries(baseExpected).some(([key, value]) => expected[key] !== value) ||
      !IDENTIFIER.test(expected.membershipId ?? "") ||
      !Number.isSafeInteger(expected.membershipVersion) || expected.membershipVersion < 1 ||
      !Number.isSafeInteger(expected.policyScopeEpoch) || expected.policyScopeEpoch < 0 ||
      !Number.isSafeInteger(expected.policyRuleVersion) || expected.policyRuleVersion < 1 ||
      typeof expected.policyRuleResourceDigest !== "string" ||
      !IDENTIFIER.test(expected.policyDecisionId ?? "") ||
      !Number.isSafeInteger(expected.expiresAt) ||
      (expected.registryLinkageDigest !== undefined && !SHA256.test(expected.registryLinkageDigest))) {
    return { valid: false, reason: "malformed" };
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const schedulerExpiry = parseProofExpiry(schedulerAssertion, "psa1");
  const directoryExpiry = parseProofExpiry(directoryReceipt, "pdr1");
  if (schedulerExpiry <= nowSeconds + 10 || directoryExpiry <= nowSeconds + 10 ||
      expected.expiresAt <= nowSeconds + 10) {
    return { valid: false, reason: "expired" };
  }
  if (expected.expiresAt > schedulerExpiry || expected.expiresAt > directoryExpiry) {
    return { valid: false, reason: "malformed" };
  }
  // This is consistency-only parsing. Platform Admission Signer remains the cryptographic verifier.
  let requestDigest;
  try {
    requestDigest = await taskAdmissionRequestDigest(expected);
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const schedulerClaims = parseProofClaims(schedulerAssertion, "psa1");
  const directoryClaims = parseProofClaims(directoryReceipt, "pdr1");
  const valid = Boolean(
    schedulerClaims &&
    schedulerClaims.iss === "platform-scheduler" &&
    schedulerClaims.aud === "platform-admission-signer" &&
    schedulerClaims.sub === "orchestrator-scheduler" &&
    schedulerClaims.operation === "issueTaskAdmission" &&
    schedulerClaims.tenantId === expected.tenantId &&
    schedulerClaims.projectId === expected.projectId &&
    schedulerClaims.taskId === expected.taskId &&
    schedulerClaims.admissionId === expected.admissionId &&
    schedulerClaims.requestDigest === requestDigest &&
    directoryClaims &&
    directoryClaims.iss === "tenant-directory" &&
    directoryClaims.aud === "platform-admission-signer" &&
    directoryClaims.decision === "allow" &&
    directoryClaims.principalId === expected.principalId &&
    directoryClaims.tenantId === expected.tenantId &&
    directoryClaims.projectId === expected.projectId &&
    directoryClaims.action === expected.action &&
    directoryClaims.resourceDigest === expected.resourceDigest &&
    directoryClaims.taskDigest === expected.taskDigest &&
    directoryClaims.requestDigest === requestDigest &&
    directoryClaims.registryLinkageDigest === expected.registryLinkageDigest &&
    directoryClaims.membershipId === expected.membershipId &&
    directoryClaims.membershipVersion === expected.membershipVersion &&
    directoryClaims.policyScopeEpoch === expected.policyScopeEpoch &&
    directoryClaims.policyRuleVersion === expected.policyRuleVersion &&
    directoryClaims.policyRuleResourceDigest === expected.policyRuleResourceDigest &&
    directoryClaims.policyDecisionId === expected.policyDecisionId
  );
  return valid ? { valid: true, requestDigest } : { valid: false, reason: "malformed" };
}

async function processIntent(queue, intent, env) {
  const nowMs = Date.now();
  let expected = intent.expected;
  let schedulerAssertion = intent.schedulerAssertion;
  let directoryReceipt = intent.directoryReceipt;
  let grant = intent.grant;
  let grantExpiresAt = intent.grantExpiresAt;
  const storedProofsPresent = (expected !== undefined && expected !== null) ||
    (schedulerAssertion !== undefined && schedulerAssertion !== null) ||
    (directoryReceipt !== undefined && directoryReceipt !== null);

  if (grant && (!Number.isSafeInteger(grantExpiresAt) ||
      grantExpiresAt <= Math.floor(nowMs / 1000))) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }

  let registryClaim;
  try {
    const claimResult = await prepareRegistryClaimForAdmission(intent, env);
    registryClaim = registryAdmissionFromClaim(claimResult, intent, env);
  } catch (error) {
    const reason = typeof error?.code === "string"
      ? error.code
      : "REGISTRY_CLAIM_EVIDENCE_INVALID";
    const retryable = [
      "REGISTRY_DISCOVERY_AUTHORITY_UNAVAILABLE",
      "REGISTRY_CLAIM_AUTHORITY_UNAVAILABLE",
      "REGISTRY_CLAIM_ASSERTION_UNAVAILABLE",
      "ORCHESTRATOR_RUNTIME_UNAVAILABLE",
      "ORCHESTRATOR_RUNTIME_AUTHENTICATION_UNAVAILABLE",
    ].includes(reason);
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable,
      code: reason,
      clearProofs: !storedProofsPresent && reason !== "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }

  let existingGrantClaims = null;
  try {
    existingGrantClaims = grant ? parseGrantClaims(grant) : null;
  } catch {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }
  const storedProofCheck = storedProofsPresent
    ? await verifyStoredAdmissionProofs(intent, expected, schedulerAssertion, directoryReceipt)
    : { valid: false, reason: "absent" };
  const storedProofsValid = storedProofCheck.valid === true;
  if (storedProofsPresent && !storedProofsValid) {
    const unusedExpiredProofs = storedProofCheck.reason === "expired" &&
      !grant && intent.grantIssueRequestDigest === "NOT_STARTED";
    const releaseOptions = {
      retryable: unusedExpiredProofs,
      code: unusedExpiredProofs
        ? "TASK_ADMISSION_PROOFS_EXPIRED"
        : "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    };
    if (unusedExpiredProofs) releaseOptions.clearProofs = true;
    await queue.release(intent.intentId, intent.leaseToken, releaseOptions);
    return;
  }
  if (grant && !storedProofsValid) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }
  if (!registryClaim &&
      (expected?.registryLinkageDigest !== undefined ||
       existingGrantClaims?.registryLinkageDigest !== undefined)) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }
  if (registryClaim && storedProofsValid &&
      expected.registryLinkageDigest === undefined) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }
  if (registryClaim && grant &&
      existingGrantClaims?.registryLinkageDigest !== expected.registryLinkageDigest) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }

  const admissionId = expected?.admissionId ?? "admission-" + intent.intentId;
  const baseExpected = await buildAdmissionExpected(intent, admissionId);
  const directoryBinding = env?.DIRECTORY_POLICY_SIGNER;
  if (((registryClaim && storedProofsValid) || (!storedProofsValid && !grant)) &&
      (!directoryBinding || typeof directoryBinding.fetch !== "function")) {
    throw new Error("Directory Policy Signer binding is unavailable.");
  }

  if (registryClaim && storedProofsValid) {
    try {
      const preflightAssertion = await createPlatformSchedulerAssertion(env, baseExpected, Date.now());
      const prepared = validateRegistryPreparation(
        await postDirectoryAdmissionRoute(directoryBinding, "/internal/v1/prepare-registry-admission", {
          expected: baseExpected,
          registryAdmission: registryClaim.registryAdmission,
          schedulerAssertion: preflightAssertion,
        }),
        baseExpected,
        registryClaim,
      );
      if (prepared.registryLinkageDigest !== expected.registryLinkageDigest) {
        throw Object.assign(new Error("Persisted Grant and current Registry linkage differ."), {
          status: 409,
          code: "REGISTRY_LINKAGE_DIGEST_MISMATCH",
        });
      }
      const directoryExpected = {
        ...expected,
        registryLinkageDigest: prepared.registryLinkageDigest,
        ...(!grant ? { admissionMode: "scheduler_registry" } : {}),
      };
      const reservation = await postDirectoryAdmissionRoute(
        directoryBinding,
        "/internal/v1/reserve-registry-admission",
        {
          expected: directoryExpected,
          registryAdmission: registryClaim.registryAdmission,
          schedulerAssertion,
        },
      );
      validateRegistryReservation(reservation, directoryExpected, registryClaim, prepared);
      if (!grant) {
        expected = directoryExpected;
        if (!await queue.storeDirectoryProof(intent.intentId, intent.leaseToken, {
          admissionId,
          expected,
          schedulerAssertion,
          directoryReceipt,
        })) return;
      }
    } catch (error) {
      const status = Number.isSafeInteger(error?.status) ? error.status : 503;
      await queue.release(intent.intentId, intent.leaseToken, {
        retryable: status === 429 || status >= 500,
        code: error?.code ?? "REGISTRY_RESERVATION_REVALIDATION_FAILED",
      });
      return;
    }
  }

  if (!grant) {
    if (!storedProofsValid) {
      let directoryExpected = baseExpected;
      let directoryResult;
    if (registryClaim) {
      try {
        const preflightAssertion = await createPlatformSchedulerAssertion(env, baseExpected, Date.now());
        const prepared = validateRegistryPreparation(
          await postDirectoryAdmissionRoute(directoryBinding, "/internal/v1/prepare-registry-admission", {
            expected: baseExpected,
            registryAdmission: registryClaim.registryAdmission,
            schedulerAssertion: preflightAssertion,
          }),
          baseExpected,
          registryClaim,
        );
        directoryExpected = {
          ...baseExpected,
          admissionMode: "scheduler_registry",
          registryLinkageDigest: prepared.registryLinkageDigest,
        };
        schedulerAssertion = await createPlatformSchedulerAssertion(env, directoryExpected, Date.now());
        const reservation = await postDirectoryAdmissionRoute(
          directoryBinding,
          "/internal/v1/reserve-registry-admission",
          {
            expected: directoryExpected,
            registryAdmission: registryClaim.registryAdmission,
            schedulerAssertion,
          },
        );
        validateRegistryReservation(reservation, directoryExpected, registryClaim, prepared);
        directoryResult = await postDirectoryAdmissionRoute(
          directoryBinding,
          "/internal/v1/authorize-registry",
          {
            expected: directoryExpected,
            registryAdmission: registryClaim.registryAdmission,
            schedulerAssertion,
          },
        );
      } catch (error) {
        const status = Number.isSafeInteger(error?.status) ? error.status : 503;
        await queue.release(intent.intentId, intent.leaseToken, {
          retryable: status === 429 || status >= 500,
          code: error?.code ?? "REGISTRY_ADMISSION_AUTHORITY_UNAVAILABLE",
          clearProofs: true,
        });
        return;
      }
    } else {
      // The signed Scheduler mode is required for every new Platform Grant.
      // Registry linkage remains absent only when this operation explicitly
      // does not require a Registry claim.
      directoryExpected = { ...baseExpected, admissionMode: "scheduler_registry" };
      schedulerAssertion = await createPlatformSchedulerAssertion(env, directoryExpected, Date.now());
      try {
        directoryResult = await postDirectoryAdmissionRoute(
          directoryBinding,
          "/internal/v1/authorize",
          { expected: directoryExpected, schedulerAssertion },
        );
      } catch (error) {
        const status = Number.isSafeInteger(error?.status) ? error.status : 503;
        if (status === 403 || status === 409) {
          const code = error?.code ?? "DIRECTORY_POLICY_DENIED";
          const retryable = status === 409 && code === "TENANT_MEMBERSHIP_STALE";
          await queue.release(intent.intentId, intent.leaseToken, {
            retryable,
            code,
            clearProofs: true,
          });
          return;
        }
        throw new Error("Directory Policy Signer is unavailable.");
      }
    }

    try {
      validateDirectoryAuthorization(directoryResult);
    } catch {
      await queue.release(intent.intentId, intent.leaseToken, {
        retryable: false,
        code: "DIRECTORY_AUTHORIZATION_EVIDENCE_INVALID",
        clearProofs: true,
      });
      return;
    }
    expected = {
      ...directoryExpected,
      membershipId: directoryResult.membershipId,
      membershipVersion: directoryResult.membershipVersion,
      policyScopeEpoch: directoryResult.policyScopeEpoch,
      policyRuleVersion: directoryResult.policyRuleVersion,
      policyRuleResourceDigest: directoryResult.policyRuleResourceDigest,
      policyDecisionId: directoryResult.policyDecisionId,
      expiresAt: Math.min(directoryResult.expiresAt, Math.floor(Date.now() / 1000) + 240),
    };
    directoryReceipt = directoryResult.directoryReceipt;
    if (!await queue.storeDirectoryProof(intent.intentId, intent.leaseToken, {
      admissionId,
      expected,
      schedulerAssertion,
      directoryReceipt,
    })) return;
    }

    if (expected?.admissionMode !== "scheduler_registry" ||
        (registryClaim
          ? !SHA256.test(expected?.registryLinkageDigest ?? "")
          : expected?.registryLinkageDigest !== undefined)) {
      await queue.release(intent.intentId, intent.leaseToken, {
        retryable: false,
        code: "TASK_ADMISSION_MODE_REQUIRED",
      });
      return;
    }

    const signer = env?.PLATFORM_ADMISSION_SIGNER;
    if (!signer || typeof signer.fetch !== "function") {
      throw new Error("Platform Admission Signer binding is unavailable.");
    }
    const requestDigest = await taskAdmissionRequestDigest(expected);
    const schedulerAssertionDigest = await taskAdmissionProofDigest(schedulerAssertion);
    const directoryReceiptDigest = await taskAdmissionProofDigest(directoryReceipt);
    const issueRequestDigest = await sha256Canonical({
      version: 1,
      requestDigest,
      schedulerAssertionDigest,
      directoryReceiptDigest,
    });
    if (!await queue.markGrantIssueStarted(intent.intentId, intent.leaseToken, issueRequestDigest)) {
      await queue.release(intent.intentId, intent.leaseToken, {
        retryable: false,
        code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
      });
      return;
    }
    const signerResponse = await signer.fetch(new Request(
      "https://platform-admission-signer.internal/internal/v1/issue",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expected, schedulerAssertion, directoryReceipt }),
      },
    ));
    if (!signerResponse.ok) {
      const error = await signerResponse.json().catch(() => null);
      const status = signerResponse.status;
      if ([400, 401, 403, 409].includes(status)) {
        await queue.release(intent.intentId, intent.leaseToken, {
          retryable: false,
          code: error?.error?.code ?? "PLATFORM_ADMISSION_REJECTED",
        });
        return;
      }
      throw new Error("Platform Admission Signer is unavailable.");
    }
    const signerResult = await signerResponse.json();
    if (typeof signerResult.grant !== "string" || !SHA256.test(signerResult.grantDigest ?? "")) {
      throw new Error("Platform Admission Signer response is invalid.");
    }
    const calculatedGrantDigest = await taskAdmissionGrantDigest(signerResult.grant);
    const grantClaims = parseGrantClaims(signerResult.grant);
    if (calculatedGrantDigest !== signerResult.grantDigest ||
        grantClaims.admissionMode !== "scheduler_registry" ||
        grantClaims.requestDigest !== requestDigest ||
        grantClaims.schedulerAssertionDigest !== schedulerAssertionDigest ||
        grantClaims.directoryReceiptDigest !== directoryReceiptDigest ||
        grantClaims.registryLinkageDigest !== expected.registryLinkageDigest) {
      await queue.release(intent.intentId, intent.leaseToken, {
        retryable: false,
        code: "PLATFORM_ADMISSION_GRANT_BINDING_INVALID",
      });
      return;
    }
    if (!await queue.storeGrant(
      intent.intentId, intent.leaseToken, signerResult.grant, grantClaims.exp, issueRequestDigest,
    )) return;
    grant = signerResult.grant;
    grantExpiresAt = grantClaims.exp;
  }

  if (!expected || typeof schedulerAssertion !== "string" || typeof directoryReceipt !== "string" ||
      typeof grant !== "string") {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }
  const grantClaims = parseGrantClaims(grant);
  const requestDigest = await taskAdmissionRequestDigest(expected);
  const schedulerAssertionDigest = await taskAdmissionProofDigest(schedulerAssertion);
  const directoryReceiptDigest = await taskAdmissionProofDigest(directoryReceipt);
  if ((grantClaims.admissionMode ?? null) !== (expected.admissionMode ?? null) ||
      grantClaims.requestDigest !== requestDigest ||
      grantClaims.schedulerAssertionDigest !== schedulerAssertionDigest ||
      grantClaims.directoryReceiptDigest !== directoryReceiptDigest ||
      grantClaims.registryLinkageDigest !== expected.registryLinkageDigest ||
      grantClaims.exp !== grantExpiresAt || grantClaims.exp > expected.expiresAt ||
      grantClaims.exp <= Math.floor(Date.now() / 1000) + 10 ||
      parseProofExpiry(schedulerAssertion, "psa1") <= Math.floor(Date.now() / 1000) + 10 ||
      parseProofExpiry(directoryReceipt, "pdr1") <= Math.floor(Date.now() / 1000) + 10) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: false,
      code: "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }

  let result;
  try {
    result = await callOrchestratorRuntime(env, "createScheduledTask", {
      task: intent.task,
      idempotencyKey: intent.idempotencyKey,
      inputHash: intent.inputHash,
      admissionGrant: grant,
      schedulerAssertion,
      directoryReceipt,
    });
  } catch (error) {
    await queue.release(intent.intentId, intent.leaseToken, {
      retryable: error?.retryable === true,
      code: typeof error?.code === "string"
        ? error.code
        : "TASK_ADMISSION_RECONCILIATION_REQUIRED",
    });
    return;
  }
  if (result?.created === true || result?.replay === true) {
    let evidence;
    try {
      evidence = await validateLedgerAdmissionResult(result, intent, expected, grant);
    } catch {
      await queue.release(intent.intentId, intent.leaseToken, {
        retryable: false, code: "TASK_ADMISSION_EVIDENCE_INVALID",
      });
      return;
    }
    await queue.complete(intent.intentId, intent.leaseToken, {
      taskId: intent.taskId, tenantId: intent.tenantId, projectId: intent.projectId,
      created: result.created === true, replay: result.replay === true,
      admissionId: expected.admissionId, evidenceVersion: 1, ...evidence,
    });
    return;
  }
  const reason = typeof result?.reason === "string" ? result.reason : "TASK_ADMISSION_FAILED";
  const retryable = reason === "TASK_ADMISSION_EXPIRED" ||
    reason === "AUTHENTICATED_WORKER_REQUIRED";
  await queue.release(intent.intentId, intent.leaseToken, {
    retryable,
    code: reason,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/internal/v1/intents") return jsonError(404, "NOT_FOUND", "Route not found.");
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "POST is required.");
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "A JSON request is required.");
    }
    let body;
    try {
      body = await readJsonLimited(request, MAX_JSON_BYTES);
      if (Object.keys(body).length !== 1 || !Object.prototype.hasOwnProperty.call(body, "intent")) {
        throw Object.assign(new Error("Invalid intent envelope."), { status: 400 });
      }
      validateIntent(body.intent);
    } catch (error) {
      return jsonError(error?.status ?? 400, "INVALID_ADMISSION_INTENT",
        error?.status === 413 ? "Request too large." : "Intent schema is invalid.");
    }
    try {
      if (!await verifyIntake(request, body, env)) {
        return jsonError(401, "ADMISSION_INTAKE_AUTHENTICATION_FAILED", "Internal intake authentication failed.");
      }
      const result = await queueStub(env).enqueueIntent(body.intent);
      if (!result.accepted) {
        return jsonError(result.busy ? 503 : 409, result.reason,
          result.busy ? "The Scheduler queue is at capacity; retry later." : "The idempotency scope conflicts with a prior intent.");
      }
      return Response.json(result, {
        status: result.replayed ? 200 : 202,
        headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    } catch {
      return jsonError(503, "ADMISSION_QUEUE_UNAVAILABLE", "The Admission Intent Queue is unavailable.");
    }
  },

  async scheduled(controller, env) {
    // Cloudflare ScheduledController exposes scheduledTime and cron; it does not
    // define an Event.type discriminator. The platform invokes this handler only
    // for a configured cron trigger, so validate the documented controller shape.
    if (!controller || !Number.isSafeInteger(controller.scheduledTime) || controller.scheduledTime < 1 ||
        (controller.cron !== undefined && typeof controller.cron !== "string")) {
      throw new TypeError("A valid Cloudflare ScheduledController is required.");
    }
    const queue = queueStub(env);
    const intents = await queue.claimBatch(Date.now(), MAX_BATCH_SIZE, CLAIM_LEASE_MS);
    for (const intent of intents) {
      try {
        await processIntent(queue, intent, env);
      } catch {
        await queue.release(intent.intentId, intent.leaseToken, {
          retryable: true,
          code: "SCHEDULER_DEPENDENCY_UNAVAILABLE",
        });
      }
    }
  },
};
