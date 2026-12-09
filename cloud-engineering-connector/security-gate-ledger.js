import { DurableObject } from "cloudflare:workers";

const SCHEMA_VERSION = 1;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const NONCE = /^[a-f0-9]{64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_UNRESOLVED_REQUESTS = 1_000;
const MAX_RETAINED_REQUESTS = 10_000;
const MAX_REQUEST_TTL_MS = 15 * 60 * 1000;
const STALE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_PRUNE_BATCH_SIZE = 100;

function requireIdentifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new TypeError(field + " must be a bounded identifier.");
  }
  return value;
}

function requireNonce(value) {
  if (typeof value !== "string" || !NONCE.test(value)) {
    throw new TypeError("nonce must be 32 random bytes encoded as 64 lowercase hexadecimal characters.");
  }
  return value;
}

function requireDigest(value, field) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new TypeError(field + " must be a lowercase SHA-256 digest.");
  }
  return value;
}

function pruneStaleInTransaction(sql, now) {
  const cutoff = now - STALE_RETENTION_MS;
  if (cutoff < 1) return 0;

  const staleRows = sql.exec(
    "SELECT request_id, correlation_id FROM security_gate_requests WHERE state = 'STALE' AND updated_at <= ? ORDER BY updated_at, request_id LIMIT ?",
    cutoff,
    STALE_PRUNE_BATCH_SIZE,
  ).toArray();

  for (const row of staleRows) {
    const deletedOutbox = sql.exec(
      "DELETE FROM security_gate_outbox WHERE correlation_id = ? RETURNING event_id",
      row.correlation_id,
    ).toArray();
    if (deletedOutbox.length > 1) {
      throw new Error("Security Gate retention found multiple outbox rows for one request.");
    }

    const deletedRequest = sql.exec(
      "DELETE FROM security_gate_requests WHERE request_id = ? AND state = 'STALE' AND updated_at <= ? RETURNING request_id",
      row.request_id,
      cutoff,
    ).toArray();
    if (deletedRequest.length !== 1 || deletedRequest[0].request_id !== row.request_id) {
      throw new Error("Security Gate stale tombstone retention did not delete exactly one request.");
    }
  }

  return staleRows.length;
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
          version INTEGER PRIMARY KEY CHECK(version > 0),
          applied_at INTEGER NOT NULL CHECK(applied_at > 0)
        )
      `);

      const currentVersion = sql.exec(
        "SELECT COALESCE(MAX(version), 0) AS version FROM security_gate_schema_migrations",
      ).toArray()[0]?.version ?? 0;

      if (currentVersion > SCHEMA_VERSION) {
        throw new Error("SecurityGateLedger schema is newer than this Worker supports.");
      }

      if (currentVersion < 1) {
        sql.exec(`
          CREATE TABLE security_gate_requests (
            request_id TEXT PRIMARY KEY,
            delivery_id TEXT NOT NULL UNIQUE,
            nonce TEXT NOT NULL UNIQUE,
            correlation_id TEXT NOT NULL UNIQUE,
            payload_digest TEXT NOT NULL CHECK(length(payload_digest) = 64),
            state TEXT NOT NULL CHECK(state IN ('ISSUED','CLAIMED','UNKNOWN','REJECTED','STALE')),
            claimed_run_id TEXT,
            claimed_run_attempt INTEGER,
            expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
            created_at INTEGER NOT NULL CHECK(created_at > 0),
            updated_at INTEGER NOT NULL CHECK(updated_at > 0),
            CHECK(
              (state = 'CLAIMED' AND claimed_run_id IS NOT NULL AND claimed_run_attempt IS NOT NULL AND claimed_run_attempt > 0)
              OR
              (state <> 'CLAIMED' AND claimed_run_id IS NULL AND claimed_run_attempt IS NULL)
            )
          )
        `);
        sql.exec("CREATE INDEX security_gate_requests_by_state_created ON security_gate_requests(state, created_at)");
        sql.exec(`
          CREATE TABLE security_gate_outbox (
            event_id TEXT PRIMARY KEY,
            correlation_id TEXT NOT NULL UNIQUE REFERENCES security_gate_requests(correlation_id) ON DELETE RESTRICT,
            envelope_digest TEXT NOT NULL CHECK(length(envelope_digest) = 64),
            status TEXT NOT NULL CHECK(status IN ('PENDING','RETRY_WAIT','DISPATCHED','DEAD_LETTER')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
            next_attempt_at INTEGER NOT NULL CHECK(next_attempt_at >= 0),
            created_at INTEGER NOT NULL CHECK(created_at > 0),
            updated_at INTEGER NOT NULL CHECK(updated_at > 0),
            last_error_code TEXT
          )
        `);
        sql.exec("CREATE INDEX security_gate_outbox_by_status_retry ON security_gate_outbox(status, next_attempt_at)");
        sql.exec(
          "INSERT INTO security_gate_schema_migrations (version, applied_at) VALUES (?, ?)",
          1,
          Date.now(),
        );
      }
    });

    return SCHEMA_VERSION;
  }

  issueRequest(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("request input must be an object.");
    }
    const requestId = requireIdentifier(input.requestId, "requestId");
    const deliveryId = requireIdentifier(input.deliveryId, "deliveryId");
    const nonce = requireNonce(input.nonce);
    const correlationId = requireIdentifier(input.correlationId, "correlationId");
    const payloadDigest = requireDigest(input.payloadDigest, "payloadDigest");
    const eventId = requireIdentifier(input.eventId, "eventId");
    const envelopeDigest = requireDigest(input.envelopeDigest, "envelopeDigest");
    const now = Date.now();
    const expiresAt = input.expiresAt;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + MAX_REQUEST_TTL_MS) {
      throw new TypeError("expiresAt must be in the future and no more than 15 minutes after issuance.");
    }
    const sql = this.ctx.storage.sql;

    return this.ctx.storage.transactionSync(() => {
      pruneStaleInTransaction(sql, now);
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE request_id = ?", requestId).toArray().length) {
        return { accepted: false, reason: "DUPLICATE_REQUEST" };
      }
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE delivery_id = ?", deliveryId).toArray().length) {
        return { accepted: false, reason: "DUPLICATE_DELIVERY" };
      }
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE nonce = ?", nonce).toArray().length) {
        return { accepted: false, reason: "DUPLICATE_NONCE" };
      }
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE correlation_id = ?", correlationId).toArray().length) {
        return { accepted: false, reason: "DUPLICATE_CORRELATION" };
      }
      if (sql.exec("SELECT 1 FROM security_gate_outbox WHERE event_id = ?", eventId).toArray().length) {
        return { accepted: false, reason: "DUPLICATE_OUTBOX_EVENT" };
      }
      const unresolvedCount = sql.exec(
        "SELECT COUNT(*) AS count FROM security_gate_requests WHERE state IN ('ISSUED','CLAIMED','UNKNOWN')",
      ).toArray()[0].count;
      if (unresolvedCount >= MAX_UNRESOLVED_REQUESTS) {
        return { accepted: false, reason: "UNRESOLVED_CAPACITY" };
      }
      const retainedCount = sql.exec(
        "SELECT COUNT(*) AS count FROM security_gate_requests",
      ).toArray()[0].count;
      if (retainedCount >= MAX_RETAINED_REQUESTS) {
        return { accepted: false, reason: "RETAINED_CAPACITY" };
      }

      const insertedRequest = sql.exec(
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ISSUED', NULL, NULL, ?, ?, ?) RETURNING request_id",
        requestId, deliveryId, nonce, correlationId, payloadDigest, expiresAt, now, now,
      ).toArray();
      if (insertedRequest.length !== 1 || insertedRequest[0].request_id !== requestId) {
        throw new Error("Security Gate request admission did not persist exactly one row.");
      }
      const insertedOutbox = sql.exec(
        "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'PENDING', 0, ?, ?, ?) RETURNING event_id",
        eventId, correlationId, envelopeDigest, now, now, now,
      ).toArray();
      if (insertedOutbox.length !== 1 || insertedOutbox[0].event_id !== eventId) {
        throw new Error("Security Gate outbox admission did not persist exactly one row.");
      }

      return {
        accepted: true,
        status: "ISSUED",
        requestId,
        correlationId,
        outboxEventId: eventId,
      };
    });
  }

  claimRequest(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("claim input must be an object.");
    }
    const nonce = requireNonce(input.nonce);
    const correlationId = requireIdentifier(input.correlationId, "correlationId");
    const runId = requireIdentifier(input.runId, "runId");
    if (!Number.isSafeInteger(input.runAttempt) || input.runAttempt < 1 || input.runAttempt > 1000) {
      throw new TypeError("runAttempt must be a positive bounded integer.");
    }
    const runAttempt = input.runAttempt;
    const now = Date.now();
    const sql = this.ctx.storage.sql;

    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec(
        "SELECT request_id, correlation_id, state, claimed_run_id, claimed_run_attempt, expires_at FROM security_gate_requests WHERE nonce = ?",
        nonce,
      ).toArray()[0];

      if (!row) return { claimed: false, reason: "UNKNOWN_REQUEST" };
      if (row.correlation_id !== correlationId) {
        return { claimed: false, reason: "CLAIM_BINDING_MISMATCH" };
      }
      if (row.expires_at <= now) {
        if (row.state === "ISSUED") {
          const stale = sql.exec(
            "UPDATE security_gate_requests SET state = 'STALE', updated_at = ? WHERE nonce = ? AND correlation_id = ? AND state = 'ISSUED' AND expires_at <= ? RETURNING request_id",
            now, nonce, correlationId, now,
          ).toArray();
          if (stale.length !== 1 || stale[0].request_id !== row.request_id) {
            return { claimed: false, reason: "UNKNOWN" };
          }
          const deadLettered = sql.exec(
            "UPDATE security_gate_outbox SET status = 'DEAD_LETTER', updated_at = ? WHERE correlation_id = ? AND status IN ('PENDING','RETRY_WAIT') RETURNING event_id",
            now, correlationId,
          ).toArray();
          if (deadLettered.length > 1) {
            throw new Error("Security Gate expiry affected more than one outbox event.");
          }
        }
        return { claimed: false, reason: "STALE" };
      }
      if (row.state === "CLAIMED") {
        if (row.claimed_run_id === runId && row.claimed_run_attempt === runAttempt) {
          return { claimed: true, idempotent: true, requestId: row.request_id };
        }
        return { claimed: false, reason: "REPLAY" };
      }
      if (row.state !== "ISSUED") return { claimed: false, reason: "UNKNOWN" };

      const updated = sql.exec(
        "UPDATE security_gate_requests SET state = 'CLAIMED', claimed_run_id = ?, claimed_run_attempt = ?, updated_at = ? WHERE nonce = ? AND correlation_id = ? AND state = 'ISSUED' RETURNING request_id",
        runId, runAttempt, now, nonce, correlationId,
      ).toArray();
      if (updated.length !== 1 || updated[0].request_id !== row.request_id) {
        return { claimed: false, reason: "UNKNOWN" };
      }
      const claimed = sql.exec(
        "SELECT request_id, state, claimed_run_id, claimed_run_attempt FROM security_gate_requests WHERE nonce = ?",
        nonce,
      ).toArray()[0];
      if (claimed?.state === "CLAIMED" &&
          claimed.claimed_run_id === runId &&
          claimed.claimed_run_attempt === runAttempt) {
        return { claimed: true, idempotent: false, requestId: claimed.request_id };
      }
      if (claimed?.state === "CLAIMED") return { claimed: false, reason: "REPLAY" };
      return { claimed: false, reason: "UNKNOWN" };
    });
  }

  pruneStale() {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => ({
      pruned: pruneStaleInTransaction(sql, now),
    }));
  }

  ping() {
    return { ok: true, schemaVersion: SCHEMA_VERSION };
  }
}
