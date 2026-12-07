import { DurableObject } from "cloudflare:workers";
import { canonicalJson, sha256Canonical } from "../orchestrator-protocol.js";
import {
  admissionTextDigest,
  decodeTaskAdmissionGrantClaims,
  taskAdmissionDigest,
  taskAdmissionRequestDigest,
} from "../orchestrator-admission.js";
import { createScheduledWorkerAssertion } from "../orchestrator-worker-identity.js";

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
const MAX_ACTIVE_INTENTS_PER_TENANT = 500;
const MAX_ACTIVE_INTENTS_PER_PROJECT = 200;
const MAX_RETAINED_INTENTS = 25_000;

function jsonError(status, code, message) {
  return Response.json({ error: { code, message } }, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeBase64Url(value, expectedLength = null) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url.");
  }
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(
    atob(normalized + "=".repeat((4 - normalized.length % 4) % 4)),
    character => character.charCodeAt(0),
  );
  if (expectedLength !== null && bytes.byteLength !== expectedLength) {
    bytes.fill(0);
    throw new TypeError("Invalid decoded length.");
  }
  return bytes;
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    typeof value === "string" ? new TextEncoder().encode(value) : value,
  ));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function parseGrantClaims(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 4 || parts[0] !== "ad1") throw new TypeError("Invalid Grant.");
  const payload = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(parts[2]));
  const claims = JSON.parse(payload);
  if (!isRecord(claims) || claims.iss !== "platform-admission-signer" ||
      !Number.isSafeInteger(claims.exp) || claims.exp < 1) throw new TypeError("Invalid Grant claims.");
  return claims;
}

function parseProofExpiry(token, prefix) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 4 || parts[0] !== prefix) return 0;
  try {
    const payload = new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(parts[2]));
    const claims = JSON.parse(payload);
    return Number.isSafeInteger(claims?.exp) ? claims.exp : 0;
  } catch {
    return 0;
  }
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

function validateSchedulerSigningConfig(env) {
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
      Object.keys(statuses).some(kid => !KEY_ID.test(kid) ||
        !isRecord(statuses[kid]) ||
        !["active", "verify_only", "revoked"].includes(statuses[kid].status))) {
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
  const { activeKid, privateJwk } = validateSchedulerSigningConfig(env);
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
      "result_json TEXT, last_error_code TEXT, next_attempt_ms INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, " +
      "UNIQUE(tenant_id, project_id, idempotency_digest), UNIQUE(tenant_id, project_id, task_id))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_platform_admission_intents_claim " +
      "ON platform_admission_intents(status, lease_until_ms, created_at)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_platform_admission_intents_tenant_active " +
      "ON platform_admission_intents(tenant_id, status)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_platform_admission_intents_project_active " +
      "ON platform_admission_intents(tenant_id, project_id, status)",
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
      // Capacity decisions and insertion share this synchronous transaction. This
      // makes the global, tenant, project, and retained-record limits linearizable.
      const retainedCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM platform_admission_intents",
      ).one().count);
      if (!Number.isSafeInteger(retainedCount) || retainedCount >= MAX_RETAINED_INTENTS) {
        return { accepted: false, busy: true, reason: "INTENT_QUEUE_STORAGE_CAPACITY_REACHED" };
      }
      const projectActiveCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM platform_admission_intents " +
        "WHERE tenant_id=? AND project_id=? AND status IN ('PENDING','PROCESSING')",
        input.tenantId, input.projectId,
      ).one().count);
      if (!Number.isSafeInteger(projectActiveCount) ||
          projectActiveCount >= MAX_ACTIVE_INTENTS_PER_PROJECT) {
        return { accepted: false, busy: true, reason: "INTENT_PROJECT_CAPACITY_REACHED" };
      }
      const tenantActiveCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM platform_admission_intents " +
        "WHERE tenant_id=? AND status IN ('PENDING','PROCESSING')",
        input.tenantId,
      ).one().count);
      if (!Number.isSafeInteger(tenantActiveCount) ||
          tenantActiveCount >= MAX_ACTIVE_INTENTS_PER_TENANT) {
        return { accepted: false, busy: true, reason: "INTENT_TENANT_CAPACITY_REACHED" };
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

  claimUnknownBatch(nowMs, limit = MAX_BATCH_SIZE, leaseMs = CLAIM_LEASE_MS) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 1 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 300_000) {
      throw new TypeError("Invalid UNKNOWN reconciliation claim parameters.");
    }
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const rows = sql.exec(
        "SELECT * FROM platform_admission_intents WHERE status='UNKNOWN' " +
        "AND (lease_token IS NULL OR lease_until_ms <= ?) " +
        "ORDER BY updated_at, intent_id LIMIT ?",
        nowMs, limit,
      ).toArray();
      return rows.map(row => {
        const leaseToken = crypto.randomUUID();
        const leaseUntilMs = nowMs + leaseMs;
        sql.exec(
          "UPDATE platform_admission_intents SET lease_token=?, lease_until_ms=?, updated_at=? " +
          "WHERE intent_id=? AND status='UNKNOWN' AND (lease_token IS NULL OR lease_until_ms <= ?)",
          leaseToken, leaseUntilMs, nowMs, row.intent_id, nowMs,
        );
        if (Number(sql.exec("SELECT changes() AS count").one().count) !== 1) return null;
        return {
          intentId: row.intent_id,
          tenantId: row.tenant_id,
          projectId: row.project_id,
          taskId: row.task_id,
          idempotencyKey: row.idempotency_key,
          inputHash: row.input_hash,
          leaseToken,
        };
      }).filter(Boolean);
    });
  }

  resolveUnknownCommitted(intentId, leaseToken, evidence) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) || !isRecord(evidence)) {
      throw new TypeError("Invalid UNKNOWN reconciliation evidence.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec(
        "SELECT tenant_id, project_id, task_id, idempotency_digest, input_hash " +
        "FROM platform_admission_intents WHERE intent_id=? AND status='UNKNOWN' AND lease_token=? AND lease_until_ms > ?",
        intentId, leaseToken, now,
      ).toArray()[0];
      if (!row) return false;
      const receipt = evidence.receipt;
      if (evidence.outcome !== "COMMITTED" ||
          evidence.task?.taskId !== row.task_id ||
          evidence.task?.tenantId !== row.tenant_id ||
          evidence.task?.projectId !== row.project_id ||
          receipt?.taskId !== row.task_id ||
          receipt?.tenantId !== row.tenant_id ||
          receipt?.projectId !== row.project_id ||
          receipt?.idempotencyKeyDigest !== row.idempotency_digest ||
          receipt?.inputHash !== row.input_hash ||
          typeof receipt?.grantDigest !== "string" || !SHA256.test(receipt.grantDigest) ||
          typeof evidence.outboxEventId !== "string" || !IDENTIFIER.test(evidence.outboxEventId)) {
        return false;
      }
      const result = sql.exec(
        "UPDATE platform_admission_intents SET status='COMPLETED', result_json=?, lease_token=NULL, " +
        "lease_until_ms=NULL, last_error_code=NULL, expected_json=NULL, scheduler_assertion=NULL, " +
        "directory_receipt=NULL, grant_token=NULL, grant_expires_at=NULL, updated_at=? " +
        "WHERE intent_id=? AND status='UNKNOWN' AND lease_token=? AND lease_until_ms > ?",
        canonicalJson({
          outcome: "COMMITTED",
          taskId: row.task_id,
          receipt: evidence.receipt,
          outboxEventId: evidence.outboxEventId,
          reconciledAt: now,
        }),
        now, intentId, leaseToken, now,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  releaseUnknownReconciliation(intentId, leaseToken, code = "LEDGER_RECONCILIATION_UNAVAILABLE") {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) || !IDENTIFIER.test(code)) {
      throw new TypeError("Invalid UNKNOWN reconciliation release.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(
        "UPDATE platform_admission_intents SET lease_token=NULL, lease_until_ms=NULL, " +
        "last_error_code=?, updated_at=? WHERE intent_id=? AND status='UNKNOWN' AND lease_token=? AND lease_until_ms > ?",
        code, now, intentId, leaseToken, now,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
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
      // A persisted Grant may already have reached the Ledger before this
      // worker lost its lease. Never replay that intent automatically.
      const expiredGrantCode = "EXPIRED_PROCESSING_GRANT_OUTCOME_UNCERTAIN";
      sql.exec(
        "UPDATE platform_admission_intents SET status='UNKNOWN', lease_token=NULL, lease_until_ms=NULL, " +
        "last_error_code=?, next_attempt_ms=0, grant_token=NULL, grant_expires_at=NULL, result_json=?, updated_at=? " +
        "WHERE status='PROCESSING' AND lease_until_ms <= ? AND grant_token IS NOT NULL",
        expiredGrantCode,
        canonicalJson({ outcome: "UNKNOWN", code: expiredGrantCode, observedAt: nowMs }),
        nowMs,
        nowMs,
      );
      const rows = sql.exec(
        "SELECT * FROM platform_admission_intents WHERE " +
        "(status='PENDING' AND next_attempt_ms <= ?) OR " +
        "(status='PROCESSING' AND lease_until_ms <= ?) ORDER BY created_at, intent_id LIMIT ?",
        nowMs, nowMs, limit,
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
        "directory_receipt=?, grant_token=NULL, grant_expires_at=NULL, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms > ?",
        admissionId, canonicalJson(expected), schedulerAssertion, directoryReceipt, now, intentId, leaseToken, now,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  storeGrant(intentId, leaseToken, grant, expiresAt) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) ||
        typeof grant !== "string" || grant.length > 4096 ||
        !Number.isSafeInteger(expiresAt) || expiresAt < 1) {
      throw new TypeError("Invalid Grant progress.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const result = sql.exec(
        "UPDATE platform_admission_intents SET grant_token=?, grant_expires_at=?, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms > ? AND directory_receipt IS NOT NULL",
        grant, expiresAt, now, intentId, leaseToken, now,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  complete(intentId, leaseToken, result) {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) || !isRecord(result)) {
      throw new TypeError("Invalid intent completion.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const update = sql.exec(
        "UPDATE platform_admission_intents SET status='COMPLETED', result_json=?, lease_token=NULL, " +
        "lease_until_ms=NULL, last_error_code=NULL, expected_json=NULL, scheduler_assertion=NULL, " +
        "directory_receipt=NULL, grant_token=NULL, grant_expires_at=NULL, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms > ?",
        canonicalJson(result), now, intentId, leaseToken, now,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }

  markUnknown(intentId, leaseToken, code = "LEDGER_OUTCOME_UNCERTAIN") {
    if (!IDENTIFIER.test(intentId) || !IDENTIFIER.test(leaseToken) || !IDENTIFIER.test(code)) {
      throw new TypeError("Invalid unknown-outcome transition.");
    }
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const result = sql.exec(
        "UPDATE platform_admission_intents SET status='UNKNOWN', lease_token=NULL, " +
        "lease_until_ms=NULL, last_error_code=?, next_attempt_ms=0, grant_token=NULL, " +
        "grant_expires_at=NULL, result_json=?, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms > ?",
        code,
        canonicalJson({ outcome: "UNKNOWN", code, observedAt: now }),
        now, intentId, leaseToken, now,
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
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms > ?",
        intentId, leaseToken, now,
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
        "grant_expires_at=CASE WHEN ? THEN NULL ELSE grant_expires_at END, updated_at=? " +
        "WHERE intent_id=? AND status='PROCESSING' AND lease_token=? AND lease_until_ms > ?",
        shouldRetry ? "PENDING" : "BLOCKED", code, nextAttemptMs,
        clearProofs ? 1 : 0, clearProofs ? 1 : 0, clearProofs ? 1 : 0,
        clearProofs ? 1 : 0, clearProofs ? 1 : 0, clearProofs ? 1 : 0,
        now, intentId, leaseToken, now,
      );
      return Number(sql.exec("SELECT changes() AS count").one().count) === 1;
    });
  }
}

async function readJsonLimited(request) {
  const length = request.headers.get("content-length");
  if (length !== null) {
    const size = Number(length);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_JSON_BYTES) {
      try { await request.body?.cancel(); } catch {}
      throw Object.assign(new Error("Request too large."), { status: 413 });
    }
  }

  const chunks = [];
  let totalBytes = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_JSON_BYTES) {
          try { await reader.cancel(); } catch {}
          throw Object.assign(new Error("Request too large."), { status: 413 });
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  let body;
  try { body = JSON.parse(text); } catch { throw Object.assign(new Error("Invalid JSON."), { status: 400 }); }
  if (!isRecord(body)) throw Object.assign(new Error("Object required."), { status: 400 });
  return body;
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

async function processIntent(queue, intent, env) {
  const nowMs = Date.now();
  let expected = intent.expected;
  let schedulerAssertion = intent.schedulerAssertion;
  let directoryReceipt = intent.directoryReceipt;
  let grant = intent.grant;

  if (grant && (!Number.isSafeInteger(intent.grantExpiresAt) || intent.grantExpiresAt <= Math.floor(nowMs / 1000))) {
    // An expired Grant does not prove that a previous Ledger request failed to commit.
    // Quarantine the intent and reconcile against Ledger evidence before any retry.
    await queue.markUnknown(
      intent.intentId,
      intent.leaseToken,
      "TASK_ADMISSION_GRANT_EXPIRED_OUTCOME_UNCERTAIN",
    );
    return;
  }

  if (!grant) {
    const existingProofsValid = expected &&
      parseProofExpiry(schedulerAssertion, "psa1") > Math.floor(nowMs / 1000) + 10 &&
      parseProofExpiry(directoryReceipt, "pdr1") > Math.floor(nowMs / 1000) + 10;
    if (!existingProofsValid) {
      const taskDigest = await taskAdmissionDigest(intent.task);
      const idempotencyKeyDigest = await admissionTextDigest(intent.idempotencyKey);
      const resourceDigest = await sha256Canonical({
        taskId: intent.taskId,
        taskDigest,
        inputHash: intent.inputHash,
      });
      const admissionId = "admission-" + intent.intentId + "-" + intent.attempt;
      expected = {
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
      schedulerAssertion = await createPlatformSchedulerAssertion(env, expected, Date.now());
      const directoryBinding = env?.DIRECTORY_POLICY_SIGNER;
      if (!directoryBinding || typeof directoryBinding.fetch !== "function") {
        throw new Error("Directory Policy Signer binding is unavailable.");
      }
      const directoryResponse = await directoryBinding.fetch(new Request(
        "https://directory-signer.internal/internal/v1/authorize",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expected, schedulerAssertion }),
        },
      ));
      if (!directoryResponse.ok) {
        const error = await directoryResponse.json().catch(() => null);
        const status = directoryResponse.status;
        if (status === 403 || status === 409) {
          const code = error?.error?.code ?? "DIRECTORY_POLICY_DENIED";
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
      const directoryResult = await directoryResponse.json();
      if (typeof directoryResult.directoryReceipt !== "string" ||
          typeof directoryResult.directoryReceiptDigest !== "string" ||
          !Number.isSafeInteger(directoryResult.expiresAt)) {
        throw new Error("Directory Policy Signer response is invalid.");
      }
      expected = {
        ...expected,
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

    const signer = env?.PLATFORM_ADMISSION_SIGNER;
    if (!signer || typeof signer.fetch !== "function") {
      throw new Error("Platform Admission Signer binding is unavailable.");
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
          clearProofs: true,
        });
        return;
      }
      throw new Error("Platform Admission Signer is unavailable.");
    }
    const signerResult = await signerResponse.json();
    if (typeof signerResult.grant !== "string" || !SHA256.test(signerResult.grantDigest ?? "")) {
      throw new Error("Platform Admission Signer response is invalid.");
    }
    const grantClaims = parseGrantClaims(signerResult.grant);
    if (!await queue.storeGrant(intent.intentId, intent.leaseToken, signerResult.grant, grantClaims.exp)) return;
    grant = signerResult.grant;
  }

  const workerAssertion = await createScheduledWorkerAssertion(
    env?.LEDGER_WORKER_ASSERTION_KEYS,
    env?.LEDGER_WORKER_ASSERTION_ACTIVE_KID,
    {
      subject: "orchestrator-scheduler",
      role: "system",
      operation: "createTask",
      nowMs: Date.now(),
    },
  );
  const ledgerBinding = env?.ORCHESTRATOR_LEDGER;
  if (!ledgerBinding || typeof ledgerBinding.idFromName !== "function" ||
      typeof ledgerBinding.get !== "function") {
    throw new Error("OrchestratorLedger binding is unavailable.");
  }
  const ledger = ledgerBinding.get(ledgerBinding.idFromName("platform-task-admission-global-v1"));
  let result;
  try {
    result = await ledger.createTask({
      task: intent.task,
      idempotencyKey: intent.idempotencyKey,
      inputHash: intent.inputHash,
      now: Date.now(),
      workerId: "orchestrator-scheduler",
      workerAssertion,
      admissionGrant: grant,
    });
  } catch {
    // The Ledger may have committed before the transport failed. Retrying
    // automatically would be unsafe without a read-after-write reconciliation.
    await queue.markUnknown(intent.intentId, intent.leaseToken, "LEDGER_OUTCOME_UNCERTAIN");
    return;
  }
  if (result?.created === true || result?.replay === true) {
    await queue.complete(intent.intentId, intent.leaseToken, {
      taskId: intent.taskId,
      tenantId: intent.tenantId,
      projectId: intent.projectId,
      created: result.created === true,
      replay: result.replay === true,
      admissionId: expected.admissionId,
    });
    return;
  }
  if (!isRecord(result) || typeof result.reason !== "string" || !IDENTIFIER.test(result.reason)) {
    await queue.markUnknown(intent.intentId, intent.leaseToken, "LEDGER_OUTCOME_UNRECOGNIZED");
    return;
  }
  const reason = result.reason;
  const retryable = reason === "TASK_ADMISSION_EXPIRED" ||
    reason === "AUTHENTICATED_WORKER_REQUIRED";
  await queue.release(intent.intentId, intent.leaseToken, {
    retryable,
    code: reason,
    clearProofs: reason === "TASK_ADMISSION_EXPIRED",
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
      body = await readJsonLimited(request);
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

    // UNKNOWN is a quarantine state, not a work queue. This bounded read-only
    // reconciliation pass can promote it only on positive Ledger evidence.
    const unknownIntents = await queue.claimUnknownBatch(Date.now(), MAX_BATCH_SIZE, CLAIM_LEASE_MS);
    const ledgerBinding = env?.ORCHESTRATOR_LEDGER;
    for (const intent of unknownIntents) {
      try {
        if (!ledgerBinding || typeof ledgerBinding.idFromName !== "function" ||
            typeof ledgerBinding.get !== "function") {
          throw new Error("OrchestratorLedger binding is unavailable.");
        }
        const ledger = ledgerBinding.get(ledgerBinding.idFromName("platform-task-admission-global-v1"));
        const evidence = await ledger.reconcileTaskAdmission({
          taskId: intent.taskId,
          tenantId: intent.tenantId,
          projectId: intent.projectId,
          idempotencyKey: intent.idempotencyKey,
          inputHash: intent.inputHash,
        });
        if (evidence?.outcome === "COMMITTED") {
          await queue.resolveUnknownCommitted(intent.intentId, intent.leaseToken, evidence);
        } else {
          const code = evidence?.outcome === "NOT_FOUND" ? "LEDGER_TASK_NOT_YET_OBSERVED"
            : evidence?.outcome === "CONFLICT" ? "LEDGER_RECONCILIATION_CONFLICT"
            : evidence?.outcome === "INTEGRITY_ERROR" ? "LEDGER_RECONCILIATION_INTEGRITY_ERROR"
            : "LEDGER_RECONCILIATION_UNAVAILABLE";
          await queue.releaseUnknownReconciliation(intent.intentId, intent.leaseToken, code);
        }
      } catch {
        await queue.releaseUnknownReconciliation(
          intent.intentId, intent.leaseToken, "LEDGER_RECONCILIATION_UNAVAILABLE",
        );
      }
    }
  },
};
