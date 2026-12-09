import { DurableObject } from "cloudflare:workers";

const SCHEMA_VERSION = 1;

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
            state TEXT NOT NULL CHECK(state IN ('ISSUED','CLAIMED','UNKNOWN','REJECTED')),
            claimed_run_id TEXT,
            claimed_run_attempt INTEGER,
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

  ping() {
    return { ok: true, schemaVersion: SCHEMA_VERSION };
  }
}
