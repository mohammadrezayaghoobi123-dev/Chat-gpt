import { DurableObject } from "cloudflare:workers";

const MAX_ENVELOPE_BYTES = 16_384;
const MAX_REQUEST_TTL_MS = 15 * 60 * 1000;
const MAX_LEASE_MS = 5 * 60 * 1000;
const MAX_OUTBOX_ATTEMPTS = 8;
const MAX_ACTIVE_REQUESTS = 1_000;
const MAX_RETAINED_REQUESTS = 10_000;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/;
const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
const REPOSITORY_ID = /^[0-9]{1,20}$/;
const SHA40 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ENVELOPE = /^mbtg1\.([a-z0-9][a-z0-9_-]{0,63})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

function fail(code, message) {
  return Object.assign(new TypeError(message), { code });
}

function identifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw fail("INVALID_INPUT", field + " must be a bounded identifier.");
  }
  return value;
}

function nonce(value) {
  if (typeof value !== "string" || !NONCE.test(value)) {
    throw fail("INVALID_INPUT", "nonce must be a canonical bounded base64url identifier.");
  }
  return value;
}

function repositoryId(value, field = "repositoryId") {
  if (typeof value !== "string" || !REPOSITORY_ID.test(value)) {
    throw fail("INVALID_INPUT", field + " must be a decimal GitHub repository ID.");
  }
  return value;
}

function sha40(value, field) {
  if (typeof value !== "string" || !SHA40.test(value)) {
    throw fail("INVALID_INPUT", field + " must be a lowercase Git SHA-1 object ID.");
  }
  return value;
}

function sha256(value, field) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw fail("INVALID_INPUT", field + " must be a lowercase SHA-256 digest.");
  }
  return value;
}

function timestamp(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw fail("INVALID_INPUT", field + " must be a positive safe integer.");
  }
  return value;
}

function envelope(value) {
  if (typeof value !== "string" ||
      new TextEncoder().encode(value).byteLength > MAX_ENVELOPE_BYTES ||
      !ENVELOPE.test(value)) {
    throw fail("INVALID_INPUT", "signedEnvelope must be a bounded mbtg1 four-segment envelope.");
  }
  return value;
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function requestRecord(row) {
  if (!row) return null;
  return {
    requestId: row.request_id,
    deliveryId: row.delivery_id,
    nonce: row.nonce,
    correlationId: row.correlation_id,
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    policyId: row.policy_id,
    policyDigest: row.policy_digest,
    envelopeSha256: row.envelope_sha256,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    runId: row.claim_run_id,
    runAttempt: row.claim_run_attempt,
    runnerRepositoryId: row.runner_repository_id,
    workflowSha: row.workflow_sha,
    claimedAt: row.claimed_at,
    unknownReasonCode: row.unknown_reason_code,
    unknownAt: row.unknown_at,
  };
}

function outboxRecord(row) {
  if (!row) return null;
  return {
    outboxId: row.outbox_id,
    requestId: row.request_id,
    correlationId: row.correlation_id,
    envelopeSha256: row.envelope_sha256,
    state: row.state,
    attempts: row.attempts,
    leaseOwner: row.lease_owner,
    leaseGeneration: row.lease_generation,
    leaseUntil: row.lease_until,
    nextAttemptAt: row.next_attempt_at,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SecurityGateLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    sql.exec("PRAGMA foreign_keys = ON");
    this.ctx.storage.transactionSync(() => {
      sql.exec(`
        CREATE TABLE IF NOT EXISTS security_gate_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at INTEGER NOT NULL
        )
      `);
      const latest = sql.exec(
        "SELECT MAX(version) AS version FROM security_gate_schema_migrations",
      ).toArray()[0]?.version ?? 0;
      if (latest > 1) throw fail("SCHEMA_TOO_NEW", "Security Gate schema version is newer than this Worker.");
      if (latest === 1) {
        const required = new Set(sql.exec(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        ).toArray().map(row => row.name));
        for (const name of ["security_gate_requests", "security_gate_outbox"]) {
          if (!required.has(name)) throw fail("SCHEMA_INCOMPLETE", "Required Security Gate table is missing: " + name);
        }
        return;
      }

      sql.exec(`
        CREATE TABLE security_gate_requests (
          request_id TEXT PRIMARY KEY,
          delivery_id TEXT NOT NULL UNIQUE,
          nonce TEXT NOT NULL UNIQUE,
          correlation_id TEXT NOT NULL UNIQUE,
          repository_id TEXT NOT NULL CHECK(length(repository_id) BETWEEN 1 AND 20 AND repository_id NOT GLOB '*[^0-9]*'),
          pull_request_number INTEGER NOT NULL CHECK(pull_request_number > 0),
          base_sha TEXT NOT NULL CHECK(length(base_sha) = 40 AND base_sha NOT GLOB '*[^0-9a-f]*'),
          head_sha TEXT NOT NULL CHECK(length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'),
          policy_id TEXT NOT NULL,
          policy_digest TEXT NOT NULL CHECK(length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*'),
          signed_envelope TEXT NOT NULL,
          envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256) = 64),
          state TEXT NOT NULL CHECK(state IN ('ISSUED','CLAIMED','STALE','UNKNOWN')),
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
          claim_run_id TEXT,
          claim_run_attempt INTEGER,
          runner_repository_id TEXT,
          workflow_sha TEXT,
          claimed_at INTEGER,
          unknown_reason_code TEXT,
          unknown_at INTEGER
        )
      `);
      sql.exec("CREATE INDEX security_gate_requests_by_state_expiry ON security_gate_requests(state, expires_at)");
      sql.exec(`
        CREATE TABLE security_gate_outbox (
          outbox_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL UNIQUE REFERENCES security_gate_requests(request_id) ON DELETE CASCADE,
          correlation_id TEXT NOT NULL UNIQUE,
          envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256) = 64),
          state TEXT NOT NULL CHECK(state IN ('READY','LEASED','RETRY_WAIT','DISPATCHED','DEAD_LETTER')),
          attempts INTEGER NOT NULL CHECK(attempts >= 0),
          lease_owner TEXT,
          lease_generation INTEGER NOT NULL CHECK(lease_generation >= 0),
          lease_until INTEGER NOT NULL CHECK(lease_until >= 0),
          next_attempt_at INTEGER NOT NULL CHECK(next_attempt_at >= 0),
          last_error_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      sql.exec("CREATE INDEX security_gate_outbox_due ON security_gate_outbox(state, next_attempt_at, created_at)");
      sql.exec(
        "INSERT INTO security_gate_schema_migrations (version, applied_at) VALUES (1, ?)",
        Date.now(),
      );
    });
  }

  ping() {
    const row = this.ctx.storage.sql.exec(
      "SELECT MAX(version) AS version FROM security_gate_schema_migrations",
    ).toArray()[0];
    const version = Number(row?.version ?? 0);
    return { ok: version === 1, schemaVersion: version };
  }

  async admitRequest(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw fail("INVALID_INPUT", "admission input must be an object.");
    }
    const deliveryId = identifier(input.deliveryId, "deliveryId");
    const requestNonce = nonce(input.nonce);
    const correlationId = identifier(input.correlationId, "correlationId");
    if (correlationId.length > 153) {
      throw fail("INVALID_INPUT", "correlationId exceeds the bounded Outbox ID length.");
    }
    const repoId = repositoryId(input.repositoryId);
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1) {
      throw fail("INVALID_INPUT", "pullRequestNumber must be a positive safe integer.");
    }
    const baseSha = sha40(input.baseSha, "baseSha");
    const headSha = sha40(input.headSha, "headSha");
    const policyId = identifier(input.policyId, "policyId");
    const policyDigest = sha256(input.policyDigest, "policyDigest");
    const signedEnvelope = envelope(input.signedEnvelope);
    const now = timestamp(input.now, "now");
    const expiresAt = timestamp(input.expiresAt, "expiresAt");
    if (expiresAt <= now || expiresAt - now > MAX_REQUEST_TTL_MS) {
      throw fail("INVALID_INPUT", "expiresAt must be within the 15-minute request TTL.");
    }
    const envelopeSha256 = await digest(signedEnvelope);
    const requestId = correlationId;
    const outboxId = "outbox:" + correlationId;
    const sql = this.ctx.storage.sql;

    return this.ctx.storage.transactionSync(() => {
      const existingDelivery = sql.exec(
        "SELECT * FROM security_gate_requests WHERE delivery_id = ?",
        deliveryId,
      ).toArray()[0];
      if (existingDelivery) {
        const exactReplay = existingDelivery.nonce === requestNonce &&
          existingDelivery.correlation_id === correlationId &&
          existingDelivery.envelope_sha256 === envelopeSha256 &&
          existingDelivery.repository_id === repoId &&
          existingDelivery.pull_request_number === input.pullRequestNumber &&
          existingDelivery.base_sha === baseSha &&
          existingDelivery.head_sha === headSha &&
          existingDelivery.policy_id === policyId &&
          existingDelivery.policy_digest === policyDigest;
        if (!exactReplay) return { status: "CONFLICT", reason: "DELIVERY_ID_CONFLICT" };
        return { status: "DUPLICATE", requestId, outboxId, envelopeSha256 };
      }

      sql.exec(
        "DELETE FROM security_gate_requests WHERE state = 'STALE' AND created_at <= ?",
        now - TOMBSTONE_RETENTION_MS,
      );
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE nonce = ?", requestNonce).toArray().length) {
        return { status: "REPLAY", reason: "NONCE_REPLAY" };
      }
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE correlation_id = ?", correlationId).toArray().length) {
        return { status: "CONFLICT", reason: "CORRELATION_CONFLICT" };
      }
      const activeCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM security_gate_requests WHERE state IN ('ISSUED','CLAIMED','UNKNOWN')",
      ).toArray()[0]?.count ?? 0);
      if (activeCount >= MAX_ACTIVE_REQUESTS) {
        return { status: "CAPACITY_EXCEEDED", reason: "ACTIVE_BACKLOG_LIMIT" };
      }
      const retainedCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM security_gate_requests",
      ).toArray()[0]?.count ?? 0);
      if (retainedCount >= MAX_RETAINED_REQUESTS) {
        return { status: "CAPACITY_EXCEEDED", reason: "RETAINED_LEDGER_LIMIT" };
      }

      sql.exec(
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce, correlation_id, repository_id, pull_request_number, base_sha, head_sha, policy_id, policy_digest, signed_envelope, envelope_sha256, state, created_at, expires_at, claim_run_id, claim_run_attempt, runner_repository_id, workflow_sha, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?, NULL, NULL, NULL, NULL, NULL)",
        requestId, deliveryId, requestNonce, correlationId, repoId, input.pullRequestNumber,
        baseSha, headSha, policyId, policyDigest, signedEnvelope, envelopeSha256, now, expiresAt,
      );
      sql.exec(
        "INSERT INTO security_gate_outbox (outbox_id, request_id, correlation_id, envelope_sha256, state, attempts, lease_owner, lease_generation, lease_until, next_attempt_at, last_error_code, created_at, updated_at) VALUES (?, ?, ?, ?, 'READY', 0, NULL, 0, 0, ?, NULL, ?, ?)",
        outboxId, requestId, correlationId, envelopeSha256, now, now, now,
      );
      return { status: "ISSUED", requestId, outboxId, envelopeSha256 };
    });
  }

  claimRequest(input = {}) {
    const requestNonce = nonce(input.nonce);
    const runId = identifier(input.runId, "runId");
    if (!Number.isSafeInteger(input.runAttempt) || input.runAttempt < 1 || input.runAttempt > 100_000) {
      throw fail("INVALID_INPUT", "runAttempt must be an integer between 1 and 100000.");
    }
    const runnerRepoId = repositoryId(input.runnerRepositoryId, "runnerRepositoryId");
    const workflowSha = sha40(input.workflowSha, "workflowSha");
    const now = timestamp(input.now, "now");
    const sql = this.ctx.storage.sql;

    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec(
        "SELECT * FROM security_gate_requests WHERE nonce = ?",
        requestNonce,
      ).toArray()[0];
      if (!row) return { status: "NOT_FOUND" };
      if (row.state === "CLAIMED") {
        const sameRun = row.claim_run_id === runId &&
          row.claim_run_attempt === input.runAttempt &&
          row.runner_repository_id === runnerRepoId &&
          row.workflow_sha === workflowSha;
        return sameRun
          ? { status: "IDEMPOTENT", requestId: row.request_id, runId, runAttempt: input.runAttempt }
          : { status: "REPLAY" };
      }
      if (row.state !== "ISSUED") return { status: row.state };
      if (row.expires_at <= now) {
        sql.exec(
          "UPDATE security_gate_requests SET state = 'STALE' WHERE request_id = ? AND state = 'ISSUED' AND expires_at <= ?",
          row.request_id, now,
        );
        sql.exec(
          "UPDATE security_gate_outbox SET state = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, last_error_code = 'REQUEST_EXPIRED', updated_at = ? WHERE request_id = ? AND state IN ('READY','RETRY_WAIT')",
          now, row.request_id,
        );
        return { status: "STALE" };
      }
      sql.exec(
        "UPDATE security_gate_requests SET state = 'CLAIMED', claim_run_id = ?, claim_run_attempt = ?, runner_repository_id = ?, workflow_sha = ?, claimed_at = ? WHERE request_id = ? AND state = 'ISSUED' AND expires_at > ?",
        runId, input.runAttempt, runnerRepoId, workflowSha, now, row.request_id, now,
      );
      const claimed = sql.exec(
        "SELECT * FROM security_gate_requests WHERE request_id = ?",
        row.request_id,
      ).toArray()[0];
      const won = claimed.state === "CLAIMED" &&
        claimed.claim_run_id === runId &&
        claimed.claim_run_attempt === input.runAttempt &&
        claimed.runner_repository_id === runnerRepoId &&
        claimed.workflow_sha === workflowSha;
      return won
        ? { status: "CLAIMED", requestId: row.request_id, runId, runAttempt: input.runAttempt }
        : { status: "REPLAY" };
    });
  }

  markClaimUnknown(input = {}) {
    const requestNonce = nonce(input.nonce);
    const runId = identifier(input.runId, "runId");
    if (!Number.isSafeInteger(input.runAttempt) || input.runAttempt < 1) {
      throw fail("INVALID_INPUT", "runAttempt must be a positive integer.");
    }
    const runnerRepoId = repositoryId(input.runnerRepositoryId, "runnerRepositoryId");
    const workflowSha = sha40(input.workflowSha, "workflowSha");
    const now = timestamp(input.now, "now");
    const reasonCode = typeof input.reasonCode === "string" &&
      /^[A-Z0-9_]{3,64}$/.test(input.reasonCode) ? input.reasonCode : null;
    if (!reasonCode) throw fail("INVALID_INPUT", "reasonCode must be a bounded uppercase code.");
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec(
        "SELECT * FROM security_gate_requests WHERE nonce = ?",
        requestNonce,
      ).toArray()[0];
      if (!row) return { updated: false, reason: "NOT_FOUND" };
      if (row.state !== "CLAIMED" || row.claim_run_id !== runId || row.claim_run_attempt !== input.runAttempt ||
          row.runner_repository_id !== runnerRepoId || row.workflow_sha !== workflowSha) {
        return { updated: false, reason: "CLAIM_MISMATCH" };
      }
      sql.exec(
        "UPDATE security_gate_requests SET state = 'UNKNOWN', unknown_reason_code = ?, unknown_at = ? WHERE request_id = ? AND state = 'CLAIMED' AND claim_run_id = ? AND claim_run_attempt = ? AND runner_repository_id = ? AND workflow_sha = ?",
        reasonCode, now, row.request_id, runId, input.runAttempt, runnerRepoId, workflowSha,
      );
      return { updated: true, state: "UNKNOWN", reasonCode, recordedAt: now };
    });
  }

  claimOutbox(input = {}) {
    const workerId = identifier(input.workerId, "workerId");
    const now = timestamp(input.now, "now");
    if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1 || input.leaseMs > MAX_LEASE_MS) {
      throw fail("INVALID_INPUT", "leaseMs must be between 1 and 300000.");
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      sql.exec(
        "UPDATE security_gate_requests SET state = 'STALE' WHERE state = 'ISSUED' AND expires_at <= ?",
        now,
      );
      sql.exec(
        "UPDATE security_gate_outbox SET state = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, last_error_code = 'REQUEST_EXPIRED', updated_at = ? WHERE request_id IN (SELECT request_id FROM security_gate_requests WHERE state = 'STALE') AND (state IN ('READY','RETRY_WAIT') OR (state = 'LEASED' AND lease_until <= ?))",
        now, now,
      );
      sql.exec(
        "UPDATE security_gate_outbox SET state = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, last_error_code = 'ATTEMPT_LIMIT', updated_at = ? WHERE state = 'LEASED' AND lease_until <= ? AND attempts >= ?",
        now, now, MAX_OUTBOX_ATTEMPTS,
      );
      const row = sql.exec(
        "SELECT o.* FROM security_gate_outbox o JOIN security_gate_requests r ON r.request_id = o.request_id WHERE r.state = 'ISSUED' AND r.expires_at > ? AND o.attempts < ? AND ((o.state IN ('READY','RETRY_WAIT') AND o.next_attempt_at <= ?) OR (o.state = 'LEASED' AND o.lease_until <= ?)) ORDER BY o.created_at, o.outbox_id LIMIT 1",
        now, MAX_OUTBOX_ATTEMPTS, now, now,
      ).toArray()[0];
      if (!row) return null;
      if (row.attempts >= MAX_OUTBOX_ATTEMPTS) {
        sql.exec(
          "UPDATE security_gate_outbox SET state = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, last_error_code = 'ATTEMPT_LIMIT', updated_at = ? WHERE outbox_id = ? AND lease_generation = ?",
          now, row.outbox_id, row.lease_generation,
        );
        return null;
      }
      const generation = row.lease_generation + 1;
      sql.exec(
        "UPDATE security_gate_outbox SET state = 'LEASED', attempts = attempts + 1, lease_owner = ?, lease_generation = ?, lease_until = ?, updated_at = ? WHERE outbox_id = ? AND lease_generation = ? AND ((state IN ('READY','RETRY_WAIT') AND next_attempt_at <= ?) OR (state = 'LEASED' AND lease_until <= ?))",
        workerId, generation, now + input.leaseMs, now, row.outbox_id, row.lease_generation, now, now,
      );
      const claimed = sql.exec(
        "SELECT o.*, r.signed_envelope, r.expires_at FROM security_gate_outbox o JOIN security_gate_requests r ON r.request_id = o.request_id WHERE o.outbox_id = ?",
        row.outbox_id,
      ).toArray()[0];
      if (claimed.state !== "LEASED" || claimed.lease_owner !== workerId || claimed.lease_generation !== generation) {
        return null;
      }
      return {
        outboxId: claimed.outbox_id,
        requestId: claimed.request_id,
        correlationId: claimed.correlation_id,
        envelopeSha256: claimed.envelope_sha256,
        signedEnvelope: claimed.signed_envelope,
        state: claimed.state,
        attempts: claimed.attempts,
        leaseGeneration: claimed.lease_generation,
        leaseUntil: claimed.lease_until,
        expiresAt: claimed.expires_at,
      };
    });
  }

  completeOutbox(input = {}) {
    const outboxId = identifier(input.outboxId, "outboxId");
    const workerId = identifier(input.workerId, "workerId");
    if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
      throw fail("INVALID_INPUT", "leaseGeneration must be a positive integer.");
    }
    const now = timestamp(input.now, "now");
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec(
        "SELECT * FROM security_gate_outbox WHERE outbox_id = ? AND state = 'LEASED' AND lease_owner = ? AND lease_generation = ? AND lease_until > ?",
        outboxId, workerId, input.leaseGeneration, now,
      ).toArray()[0];
      if (!row) return { completed: false, reason: "LEASE_LOST" };
      sql.exec(
        "UPDATE security_gate_outbox SET state = 'DISPATCHED', lease_owner = NULL, lease_until = 0, updated_at = ? WHERE outbox_id = ? AND state = 'LEASED' AND lease_owner = ? AND lease_generation = ?",
        now, outboxId, workerId, input.leaseGeneration,
      );
      return { completed: true, state: "DISPATCHED" };
    });
  }

  failOutbox(input = {}) {
    const outboxId = identifier(input.outboxId, "outboxId");
    const workerId = identifier(input.workerId, "workerId");
    if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
      throw fail("INVALID_INPUT", "leaseGeneration must be a positive integer.");
    }
    const now = timestamp(input.now, "now");
    const retryAt = timestamp(input.retryAt, "retryAt");
    if (retryAt < now || retryAt - now > 24 * 60 * 60 * 1000) throw fail("INVALID_INPUT", "retryAt must be between now and 24 hours from now.");
    if (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > MAX_OUTBOX_ATTEMPTS) {
      throw fail("INVALID_INPUT", "maxAttempts must be between 1 and 8.");
    }
    if (typeof input.errorCode !== "string" || !/^[A-Z0-9_]{3,64}$/.test(input.errorCode)) {
      throw fail("INVALID_INPUT", "errorCode must be a bounded uppercase code.");
    }
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec(
        "SELECT * FROM security_gate_outbox WHERE outbox_id = ? AND state = 'LEASED' AND lease_owner = ? AND lease_generation = ? AND lease_until > ?",
        outboxId, workerId, input.leaseGeneration, now,
      ).toArray()[0];
      if (!row) return { updated: false, reason: "LEASE_LOST" };
      const state = row.attempts >= input.maxAttempts ? "DEAD_LETTER" : "RETRY_WAIT";
      sql.exec(
        "UPDATE security_gate_outbox SET state = ?, lease_owner = NULL, lease_until = 0, next_attempt_at = ?, last_error_code = ?, updated_at = ? WHERE outbox_id = ? AND state = 'LEASED' AND lease_owner = ? AND lease_generation = ?",
        state, retryAt, input.errorCode, now, outboxId, workerId, input.leaseGeneration,
      );
      return { updated: true, state, nextAttemptAt: retryAt };
    });
  }

  getRequest(input = {}) {
    const requestNonce = nonce(input.nonce);
    const row = this.ctx.storage.sql.exec(
      "SELECT * FROM security_gate_requests WHERE nonce = ?",
      requestNonce,
    ).toArray()[0];
    return requestRecord(row);
  }

  getOutbox(input = {}) {
    const outboxId = identifier(input.outboxId, "outboxId");
    const row = this.ctx.storage.sql.exec(
      "SELECT * FROM security_gate_outbox WHERE outbox_id = ?",
      outboxId,
    ).toArray()[0];
    return outboxRecord(row);
  }
}
