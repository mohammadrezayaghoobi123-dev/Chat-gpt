import { DurableObject } from "cloudflare:workers";

const SCHEMA_VERSION = 2;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const NONCE = /^[a-f0-9]{64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_UNRESOLVED_REQUESTS = 1_000;
const MAX_RETAINED_REQUESTS = 10_000;
const MAX_REQUEST_TTL_MS = 15 * 60 * 1000;
const STALE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_PRUNE_BATCH_SIZE = 100;
const MAX_OUTBOX_ATTEMPTS = 8;
const MAX_OUTBOX_LEASE_MS = 5 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
const RETRY_BASE_DELAY_MS = 60 * 1000;
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;
const KEY_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

function requireIdentifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new TypeError(field + " must be a bounded identifier.");
  }
  return value;
}

// The trusted B admission layer generates a random nonce, hashes it, and passes
// only the digest here. This ledger must never persist or accept the raw nonce.
function requireNonceHash(value) {
  if (typeof value !== "string" || !NONCE.test(value)) {
    throw new TypeError("nonceHash must be a SHA-256 digest encoded as 64 lowercase hexadecimal characters.");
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

  async ensureSchema() {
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
      if (currentVersion === 0) {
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
            envelope TEXT NOT NULL CHECK(length(envelope) BETWEEN 1 AND 24576),
            status TEXT NOT NULL CHECK(status IN ('PENDING','LEASED','RETRY_WAIT','DISPATCHED','DEAD_LETTER')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0 AND attempts <= 8),
            lease_owner TEXT,
            lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0),
            lease_until INTEGER NOT NULL DEFAULT 0 CHECK(lease_until >= 0),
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

    let currentVersion = sql.exec(
      "SELECT COALESCE(MAX(version), 0) AS version FROM security_gate_schema_migrations",
    ).toArray()[0]?.version ?? 0;
    if (currentVersion === 1) {
      const requestCount = sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0]?.count ?? 0;
      const outboxCount = sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0]?.count ?? 0;
      if (requestCount !== 0 || outboxCount !== 0) {
        throw new Error("SecurityGateLedger v1 contains persisted request or envelope records; explicit reissue is required before nonce-hash migration.");
      }
      this.ctx.storage.transactionSync(() => {
        const version = sql.exec(
          "SELECT COALESCE(MAX(version), 0) AS version FROM security_gate_schema_migrations",
        ).toArray()[0]?.version ?? 0;
        if (version !== 1) throw new Error("SecurityGateLedger migration state changed unexpectedly.");
        sql.exec("ALTER TABLE security_gate_requests RENAME COLUMN nonce TO nonce_hash");
        sql.exec(
          "INSERT INTO security_gate_schema_migrations (version, applied_at) VALUES (?, ?)",
          2,
          Date.now(),
        );
      });
      currentVersion = 2;
    }
    if (currentVersion !== SCHEMA_VERSION) {
      throw new Error("SecurityGateLedger schema integrity check failed: unsupported migration state.");
    }

    const requiredTables = sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)",
      "security_gate_schema_migrations", "security_gate_requests", "security_gate_outbox",
    ).toArray();
    if (requiredTables.length !== 3) throw new Error("Security Gate schema integrity check failed: required table missing.");
    const migrationRows = sql.exec(
      "SELECT version FROM security_gate_schema_migrations ORDER BY version",
    ).toArray();
    if (migrationRows.length !== 2 || migrationRows[0]?.version !== 1 || migrationRows[1]?.version !== 2) {
      throw new Error("Security Gate schema integrity check failed: migration ledger mismatch.");
    }
    const requestColumns = sql.exec("PRAGMA table_info(security_gate_requests)").toArray().map(row => row.name);
    if (!requestColumns.includes("nonce_hash") || requestColumns.includes("nonce")) {
      throw new Error("Security Gate schema integrity check failed: nonce hash column mismatch.");
    }
    if (sql.exec("PRAGMA foreign_key_check").toArray().length !== 0) {
      throw new Error("Security Gate schema integrity check failed: foreign-key violation.");
    }
    return SCHEMA_VERSION;
  }

  async issueRequest(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("request input must be an object.");
    }
    const requestId = requireIdentifier(input.requestId, "requestId");
    const deliveryId = requireIdentifier(input.deliveryId, "deliveryId");
    // The caller must sign an envelope containing this nonceHash, never the raw nonce.
    // This class checks transport shape/digest only; it does not verify the Ed25519 signer.
    if (Object.prototype.hasOwnProperty.call(input, "nonce")) throw new TypeError("raw nonce is forbidden; supply nonceHash only.");
    const nonceHash = requireNonceHash(input.nonceHash);
    const correlationId = requireIdentifier(input.correlationId, "correlationId");
    const payloadDigest = requireDigest(input.payloadDigest, "payloadDigest");
    const eventId = requireIdentifier(input.eventId, "eventId");
    const envelopeDigest = requireDigest(input.envelopeDigest, "envelopeDigest");
    if (typeof input.envelope !== "string" || input.envelope.length < 1) {
      throw new TypeError("envelope must be a non-empty signed transport.");
    }
    const envelope = input.envelope;
    const envelopeBytes = new TextEncoder().encode(envelope);
    if (envelopeBytes.byteLength > 24 * 1024) {
      throw new TypeError("envelope must not exceed 24 KiB.");
    }
    const segments = envelope.split(".");
    if (segments.length !== 4 || segments[0] !== "mbtg1" ||
        !KEY_ID.test(segments[1]) ||
        !BASE64URL_SEGMENT.test(segments[2]) ||
        !BASE64URL_SEGMENT.test(segments[3])) {
      throw new TypeError("envelope must use the four-segment mbtg1 transport format.");
    }
    const envelopeHash = new Uint8Array(await crypto.subtle.digest("SHA-256", envelopeBytes));
    const actualEnvelopeDigest = Array.from(envelopeHash, byte => byte.toString(16).padStart(2, "0")).join("");
    if (actualEnvelopeDigest !== envelopeDigest) {
      throw new TypeError("envelopeDigest does not match the exact signed envelope bytes.");
    }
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
      if (sql.exec("SELECT 1 FROM security_gate_requests WHERE nonce_hash = ?", nonceHash).toArray().length) {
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
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce_hash, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ISSUED', NULL, NULL, ?, ?, ?) RETURNING request_id",
        requestId, deliveryId, nonceHash, correlationId, payloadDigest, expiresAt, now, now,
      ).toArray();
      if (insertedRequest.length !== 1 || insertedRequest[0].request_id !== requestId) {
        throw new Error("Security Gate request admission did not persist exactly one row.");
      }
      const insertedOutbox = sql.exec(
        "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, envelope, status, attempts, lease_owner, lease_generation, lease_until, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'PENDING', 0, NULL, 0, 0, ?, ?, ?) RETURNING event_id",
        eventId, correlationId, envelopeDigest, envelope, now, now, now,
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

  async claimRequest(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("claim input must be an object.");
    }
    // This is an internal one-time ledger primitive, not an authentication endpoint.
    // The B caller must verify the GitHub OIDC identity before invoking it.
    if (Object.prototype.hasOwnProperty.call(input, "nonce")) throw new TypeError("raw nonce is forbidden; supply nonceHash only.");
    const nonceHash = requireNonceHash(input.nonceHash);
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
        "SELECT request_id, correlation_id, state, claimed_run_id, claimed_run_attempt, expires_at FROM security_gate_requests WHERE nonce_hash = ?",
        nonceHash,
      ).toArray()[0];

      if (!row) return { claimed: false, reason: "UNKNOWN_REQUEST" };
      if (row.correlation_id !== correlationId) {
        return { claimed: false, reason: "CLAIM_BINDING_MISMATCH" };
      }
      if (row.expires_at <= now) {
        if (row.state === "ISSUED") {
          const stale = sql.exec(
            "UPDATE security_gate_requests SET state = 'STALE', updated_at = ? WHERE nonce_hash = ? AND correlation_id = ? AND state = 'ISSUED' AND expires_at <= ? RETURNING request_id",
            now, nonceHash, correlationId, now,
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
        "UPDATE security_gate_requests SET state = 'CLAIMED', claimed_run_id = ?, claimed_run_attempt = ?, updated_at = ? WHERE nonce_hash = ? AND correlation_id = ? AND state = 'ISSUED' RETURNING request_id",
        runId, runAttempt, now, nonceHash, correlationId,
      ).toArray();
      if (updated.length !== 1 || updated[0].request_id !== row.request_id) {
        return { claimed: false, reason: "UNKNOWN" };
      }
      const claimed = sql.exec(
        "SELECT request_id, state, claimed_run_id, claimed_run_attempt FROM security_gate_requests WHERE nonce_hash = ?",
        nonceHash,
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

  leaseOutbox(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("outbox lease input must be an object.");
    }
    const workerId = requireIdentifier(input.workerId, "workerId");
    const now = Date.now();
    const sql = this.ctx.storage.sql;

    return this.ctx.storage.transactionSync(() => {
      const expiredRequests = sql.exec(
        "UPDATE security_gate_requests SET state = 'STALE', updated_at = ? WHERE state = 'ISSUED' AND expires_at <= ? RETURNING correlation_id",
        now, now,
      ).toArray();
      if (expiredRequests.length) {
        sql.exec(
          "UPDATE security_gate_outbox SET status = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, updated_at = ? WHERE status IN ('PENDING','LEASED','RETRY_WAIT') AND correlation_id IN (SELECT correlation_id FROM security_gate_requests WHERE state = 'STALE')",
          now,
        );
      }

      const candidate = sql.exec(
        "SELECT outbox.event_id, outbox.correlation_id, outbox.envelope, outbox.envelope_digest, outbox.attempts, outbox.lease_generation, request.request_id, request.expires_at FROM security_gate_outbox AS outbox JOIN security_gate_requests AS request ON request.correlation_id = outbox.correlation_id WHERE request.state = 'ISSUED' AND request.expires_at > ? AND ((outbox.status IN ('PENDING','RETRY_WAIT') AND outbox.next_attempt_at <= ?) OR (outbox.status = 'LEASED' AND outbox.lease_until <= ?)) ORDER BY outbox.next_attempt_at, outbox.created_at, outbox.event_id LIMIT 1",
        now, now, now,
      ).toArray()[0];

      if (!candidate) return { leased: false, reason: "NO_DUE_EVENT" };
      if (candidate.attempts >= MAX_OUTBOX_ATTEMPTS) {
        sql.exec(
          "UPDATE security_gate_outbox SET status = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND status IN ('PENDING','LEASED','RETRY_WAIT')",
          now, candidate.event_id,
        );
        return { leased: false, reason: "MAX_ATTEMPTS" };
      }

      const leaseGeneration = candidate.lease_generation + 1;
      const leaseUntil = Math.min(now + MAX_OUTBOX_LEASE_MS, candidate.expires_at);
      const leased = sql.exec(
        "UPDATE security_gate_outbox SET status = 'LEASED', attempts = attempts + 1, lease_owner = ?, lease_generation = ?, lease_until = ?, updated_at = ? WHERE event_id = ? AND ((status IN ('PENDING','RETRY_WAIT') AND next_attempt_at <= ?) OR (status = 'LEASED' AND lease_until <= ?)) AND EXISTS (SELECT 1 FROM security_gate_requests WHERE correlation_id = ? AND state = 'ISSUED' AND expires_at > ?) RETURNING event_id",
        workerId, leaseGeneration, leaseUntil, now, candidate.event_id, now, now,
        candidate.correlation_id, now,
      ).toArray();
      if (leased.length !== 1 || leased[0].event_id !== candidate.event_id) {
        return { leased: false, reason: "UNKNOWN" };
      }

      return {
        leased: true,
        eventId: candidate.event_id,
        correlationId: candidate.correlation_id,
        requestId: candidate.request_id,
        envelope: candidate.envelope,
        envelopeDigest: candidate.envelope_digest,
        attempts: candidate.attempts + 1,
        leaseOwner: workerId,
        leaseGeneration,
        leaseUntil,
      };
    });
  }

  recordOutboxDispatchResult(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("outbox result input must be an object.");
    }
    const eventId = requireIdentifier(input.eventId, "eventId");
    const leaseOwner = requireIdentifier(input.leaseOwner, "leaseOwner");
    if (!Number.isSafeInteger(input.leaseGeneration) || input.leaseGeneration < 1) {
      throw new TypeError("leaseGeneration must be a positive safe integer.");
    }
    const leaseGeneration = input.leaseGeneration;
    if (!["DISPATCHED", "TRANSIENT_FAILURE", "PERMANENT_FAILURE"].includes(input.outcome)) {
      throw new TypeError("outcome must be a supported dispatch result.");
    }
    const outcome = input.outcome;
    const errorCode = input.errorCode ?? null;
    if (errorCode !== null && (typeof errorCode !== "string" || !ERROR_CODE.test(errorCode))) {
      throw new TypeError("errorCode must be a bounded uppercase code.");
    }
    const now = Date.now();
    const sql = this.ctx.storage.sql;

    return this.ctx.storage.transactionSync(() => {
      const row = sql.exec(
        "SELECT event_id, correlation_id, attempts FROM security_gate_outbox WHERE event_id = ? AND status = 'LEASED' AND lease_owner = ? AND lease_generation = ? AND lease_until > ?",
        eventId, leaseOwner, leaseGeneration, now,
      ).toArray()[0];
      if (!row) return { recorded: false, reason: "LEASE_MISMATCH" };

      const request = sql.exec(
        "SELECT state, expires_at FROM security_gate_requests WHERE correlation_id = ?",
        row.correlation_id,
      ).toArray()[0];
      const requestStateAllowsOutcome = request?.state === "ISSUED" ||
        (request?.state === "CLAIMED" && outcome === "DISPATCHED");
      const expiredIssuedRequest = request?.state === "ISSUED" && request.expires_at <= now;
      if (!requestStateAllowsOutcome || expiredIssuedRequest) {
        if (request?.state === "ISSUED" && expiredIssuedRequest) {
          sql.exec(
            "UPDATE security_gate_requests SET state = 'STALE', updated_at = ? WHERE correlation_id = ? AND state = 'ISSUED' RETURNING request_id",
            now, row.correlation_id,
          ).toArray();
        }
        sql.exec(
          "UPDATE security_gate_outbox SET status = 'DEAD_LETTER', lease_owner = NULL, lease_until = 0, updated_at = ? WHERE event_id = ? AND status = 'LEASED' AND lease_owner = ? AND lease_generation = ? RETURNING event_id",
          now, eventId, leaseOwner, leaseGeneration,
        ).toArray();
        return { recorded: false, reason: "STALE" };
      }

      let status;
      let nextAttemptAt = 0;
      let storedErrorCode = errorCode;
      if (outcome === "DISPATCHED") {
        status = "DISPATCHED";
        storedErrorCode = null;
      } else if (outcome === "PERMANENT_FAILURE" || row.attempts >= MAX_OUTBOX_ATTEMPTS) {
        status = "DEAD_LETTER";
      } else {
        status = "RETRY_WAIT";
        const delay = Math.min(
          RETRY_BASE_DELAY_MS * (2 ** Math.max(0, row.attempts - 1)),
          MAX_RETRY_DELAY_MS,
        );
        nextAttemptAt = Math.min(now + delay, now + MAX_RETRY_DELAY_MS);
      }

      const updated = sql.exec(
        "UPDATE security_gate_outbox SET status = ?, lease_owner = NULL, lease_until = 0, next_attempt_at = ?, last_error_code = ?, updated_at = ? WHERE event_id = ? AND status = 'LEASED' AND lease_owner = ? AND lease_generation = ? AND lease_until > ? RETURNING event_id",
        status, nextAttemptAt, storedErrorCode, now, eventId, leaseOwner, leaseGeneration, now,
      ).toArray();
      if (updated.length !== 1 || updated[0].event_id !== eventId) {
        return { recorded: false, reason: "LEASE_MISMATCH" };
      }
      return {
        recorded: true,
        status,
        attempts: row.attempts,
        nextAttemptAt: status === "RETRY_WAIT" ? nextAttemptAt : null,
      };
    });
  }

  pruneStale() {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => ({
      pruned: pruneStaleInTransaction(sql, now),
    }));
  }

  async ping() {
    await this.ensureSchema();
    return { ok: true, schemaVersion: SCHEMA_VERSION };
  }
}
