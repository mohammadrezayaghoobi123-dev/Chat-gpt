import { DurableObject } from "cloudflare:workers";
import { sha256Canonical } from "../orchestrator-protocol.js";

const SCHEMA_VERSION = 1;
const TTL_SECONDS = 900;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const REQUIRED_TABLES = [
  "registry_terminal_attestor_schema_migrations",
  "registry_terminal_attestor_issuance",
  "registry_terminal_attestor_events",
];
const REQUIRED_TRIGGER_SQL = {
  registry_terminal_attestor_issuance_no_delete: "CREATE TRIGGER registry_terminal_attestor_issuance_no_delete BEFORE DELETE ON registry_terminal_attestor_issuance BEGIN SELECT RAISE(ABORT, 'registry terminal attestor issuance is append-only'); END",
  registry_terminal_attestor_issuance_no_replace: "CREATE TRIGGER registry_terminal_attestor_issuance_no_replace BEFORE INSERT ON registry_terminal_attestor_issuance WHEN EXISTS(SELECT 1 FROM registry_terminal_attestor_issuance WHERE operation_id=NEW.operation_id OR jti=NEW.jti) BEGIN SELECT RAISE(ABORT, 'registry terminal attestor issuance replacement is forbidden'); END",
  registry_terminal_attestor_issuance_update_guard: "CREATE TRIGGER registry_terminal_attestor_issuance_update_guard BEFORE UPDATE ON registry_terminal_attestor_issuance WHEN OLD.operation_id<>NEW.operation_id OR OLD.evidence_digest<>NEW.evidence_digest OR OLD.created_at<>NEW.created_at OR NOT ((OLD.generation=NEW.generation AND OLD.jti=NEW.jti AND OLD.issued_at=NEW.issued_at AND OLD.expires_at=NEW.expires_at AND OLD.assertion IS NULL AND NEW.assertion IS NOT NULL AND OLD.assertion_digest IS NULL AND NEW.assertion_digest IS NOT NULL AND NEW.updated_at>=OLD.updated_at) OR (NEW.generation=OLD.generation+1 AND OLD.expires_at<=NEW.issued_at AND NEW.jti<>OLD.jti AND NEW.assertion IS NULL AND NEW.assertion_digest IS NULL AND NEW.updated_at>=OLD.updated_at)) BEGIN SELECT RAISE(ABORT, 'registry terminal attestor issuance transition invalid'); END",
  registry_terminal_attestor_events_no_update: "CREATE TRIGGER registry_terminal_attestor_events_no_update BEFORE UPDATE ON registry_terminal_attestor_events BEGIN SELECT RAISE(ABORT, 'registry terminal attestor events are append-only'); END",
  registry_terminal_attestor_events_no_delete: "CREATE TRIGGER registry_terminal_attestor_events_no_delete BEFORE DELETE ON registry_terminal_attestor_events BEGIN SELECT RAISE(ABORT, 'registry terminal attestor events are append-only'); END",
  registry_terminal_attestor_events_no_replace: "CREATE TRIGGER registry_terminal_attestor_events_no_replace BEFORE INSERT ON registry_terminal_attestor_events WHEN EXISTS(SELECT 1 FROM registry_terminal_attestor_events WHERE event_id=NEW.event_id OR (operation_id=NEW.operation_id AND generation=NEW.generation AND event_type=NEW.event_type)) BEGIN SELECT RAISE(ABORT, 'registry terminal attestor event replacement is forbidden'); END",
  registry_terminal_attestor_events_sequence_guard: "CREATE TRIGGER registry_terminal_attestor_events_sequence_guard BEFORE INSERT ON registry_terminal_attestor_events WHEN NOT EXISTS(SELECT 1 FROM registry_terminal_attestor_issuance i WHERE i.operation_id=NEW.operation_id AND i.generation=NEW.generation AND i.evidence_digest=NEW.evidence_digest AND i.jti=NEW.jti) OR (NEW.event_type='ISSUED' AND NOT EXISTS(SELECT 1 FROM registry_terminal_attestor_events e WHERE e.operation_id=NEW.operation_id AND e.generation=NEW.generation AND e.event_type='RESERVED')) BEGIN SELECT RAISE(ABORT, 'registry terminal attestor event sequence invalid'); END",
};
const REQUIRED_TRIGGERS = Object.keys(REQUIRED_TRIGGER_SQL);
function normalizeSql(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().replace(/;$/, "") : "";
}

function fail(code) {
  return Object.assign(new Error("Registry Terminal Attestor issuance registry rejected the operation."), { code });
}

function validateScope({ operationId, evidenceDigest, nowMs, ttlSeconds = TTL_SECONDS } = {}) {
  if (typeof operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(operationId) ||
      !SHA256.test(evidenceDigest ?? "") ||
      !Number.isSafeInteger(nowMs) || nowMs < 1 ||
      ttlSeconds !== TTL_SECONDS) throw fail("REGISTRY_TERMINAL_ATTESTOR_INPUT_INVALID");
}

function validateIssuanceInput(input = {}) {
  validateScope(input);
  if (!Number.isSafeInteger(input.generation) || input.generation < 1 ||
      !IDENTIFIER.test(input.jti ?? "") ||
      !Number.isSafeInteger(input.issuedAt) || input.issuedAt < 1 ||
      !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt - input.issuedAt !== TTL_SECONDS * 1000 ||
      typeof input.assertion !== "string" || input.assertion.length < 1 || input.assertion.length > 8192 ||
      !SHA256.test(input.assertionDigest ?? "") ||
      !Number.isSafeInteger(input.nowMs) || input.nowMs < input.issuedAt) {
    throw fail("REGISTRY_TERMINAL_ATTESTOR_INPUT_INVALID");
  }
  if (input.nowMs >= input.expiresAt) {
    throw fail("REGISTRY_TERMINAL_ATTESTOR_ISSUANCE_EXPIRED");
  }
}

function appendEvent(sql, { operationId, generation, eventType, evidenceDigest, jti, nowMs }) {
  sql.exec(
    "INSERT INTO registry_terminal_attestor_events(" +
    "event_id, operation_id, generation, event_type, evidence_digest, jti, created_at" +
    ") VALUES(?, ?, ?, ?, ?, ?, ?)",
    "rta-event-" + crypto.randomUUID(),
    operationId,
    generation,
    eventType,
    evidenceDigest,
    jti,
    nowMs,
  );
}

export class RegistryTerminalAttestationRegistry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  ensureSchema() {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS registry_terminal_attestor_schema_migrations (" +
        "version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL CHECK(applied_at>0))",
      );
      const version = Number(sql.exec(
        "SELECT MAX(version) AS version FROM registry_terminal_attestor_schema_migrations",
      ).one().version ?? 0);
      if (version > SCHEMA_VERSION || version < 0) {
        throw fail("REGISTRY_TERMINAL_ATTESTOR_SCHEMA_UNSUPPORTED");
      }
      if (version === 0) {
        sql.exec(
          "CREATE TABLE registry_terminal_attestor_issuance (" +
          "operation_id TEXT PRIMARY KEY CHECK(length(operation_id)=67 AND operation_id GLOB 'op-[0-9a-f]*'), " +
          "evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'), " +
          "generation INTEGER NOT NULL CHECK(generation>0), jti TEXT NOT NULL UNIQUE, " +
          "issued_at INTEGER NOT NULL CHECK(issued_at>0), expires_at INTEGER NOT NULL CHECK(expires_at>issued_at), " +
          "assertion TEXT, assertion_digest TEXT, created_at INTEGER NOT NULL CHECK(created_at>0), " +
          "updated_at INTEGER NOT NULL CHECK(updated_at>=created_at), " +
          "CHECK((assertion IS NULL AND assertion_digest IS NULL) OR " +
          "(assertion IS NOT NULL AND length(assertion)>0 AND assertion_digest IS NOT NULL AND " +
          "length(assertion_digest)=64 AND assertion_digest NOT GLOB '*[^0-9a-f]*')))",
        );
        sql.exec(
          "CREATE TABLE registry_terminal_attestor_events (" +
          "event_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0), " +
          "event_type TEXT NOT NULL CHECK(event_type IN ('RESERVED','ISSUED')), " +
          "evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'), " +
          "jti TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>0), " +
          "UNIQUE(operation_id, generation, event_type), " +
          "FOREIGN KEY(operation_id) REFERENCES registry_terminal_attestor_issuance(operation_id))",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_issuance_no_delete " +
          "BEFORE DELETE ON registry_terminal_attestor_issuance " +
          "BEGIN SELECT RAISE(ABORT, 'registry terminal attestor issuance is append-only'); END",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_issuance_no_replace " +
          "BEFORE INSERT ON registry_terminal_attestor_issuance " +
          "WHEN EXISTS(SELECT 1 FROM registry_terminal_attestor_issuance WHERE operation_id=NEW.operation_id OR jti=NEW.jti) " +
          "BEGIN SELECT RAISE(ABORT, 'registry terminal attestor issuance replacement is forbidden'); END",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_issuance_update_guard " +
          "BEFORE UPDATE ON registry_terminal_attestor_issuance " +
          "WHEN OLD.operation_id<>NEW.operation_id OR OLD.evidence_digest<>NEW.evidence_digest OR " +
          "OLD.created_at<>NEW.created_at OR " +
          "NOT (" +
          "(OLD.generation=NEW.generation AND OLD.jti=NEW.jti AND OLD.issued_at=NEW.issued_at AND " +
          "OLD.expires_at=NEW.expires_at AND OLD.assertion IS NULL AND NEW.assertion IS NOT NULL AND " +
          "OLD.assertion_digest IS NULL AND NEW.assertion_digest IS NOT NULL AND NEW.updated_at>=OLD.updated_at) OR " +
          "(NEW.generation=OLD.generation+1 AND OLD.expires_at<=NEW.issued_at AND NEW.jti<>OLD.jti AND " +
          "NEW.assertion IS NULL AND NEW.assertion_digest IS NULL AND NEW.updated_at>=OLD.updated_at)" +
          ") BEGIN SELECT RAISE(ABORT, 'registry terminal attestor issuance transition invalid'); END",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_events_no_update " +
          "BEFORE UPDATE ON registry_terminal_attestor_events " +
          "BEGIN SELECT RAISE(ABORT, 'registry terminal attestor events are append-only'); END",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_events_no_delete " +
          "BEFORE DELETE ON registry_terminal_attestor_events " +
          "BEGIN SELECT RAISE(ABORT, 'registry terminal attestor events are append-only'); END",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_events_no_replace " +
          "BEFORE INSERT ON registry_terminal_attestor_events " +
          "WHEN EXISTS(SELECT 1 FROM registry_terminal_attestor_events WHERE event_id=NEW.event_id OR " +
          "(operation_id=NEW.operation_id AND generation=NEW.generation AND event_type=NEW.event_type)) " +
          "BEGIN SELECT RAISE(ABORT, 'registry terminal attestor event replacement is forbidden'); END",
        );
        sql.exec(
          "CREATE TRIGGER registry_terminal_attestor_events_sequence_guard " +
          "BEFORE INSERT ON registry_terminal_attestor_events " +
          "WHEN NOT EXISTS(SELECT 1 FROM registry_terminal_attestor_issuance i " +
          "WHERE i.operation_id=NEW.operation_id AND i.generation=NEW.generation AND " +
          "i.evidence_digest=NEW.evidence_digest AND i.jti=NEW.jti) OR " +
          "(NEW.event_type='ISSUED' AND NOT EXISTS(SELECT 1 FROM registry_terminal_attestor_events e " +
          "WHERE e.operation_id=NEW.operation_id AND e.generation=NEW.generation AND e.event_type='RESERVED')) " +
          "BEGIN SELECT RAISE(ABORT, 'registry terminal attestor event sequence invalid'); END",
        );
        sql.exec(
          "INSERT INTO registry_terminal_attestor_schema_migrations(version, applied_at) VALUES(1, ?)",
          Date.now(),
        );
      }
      const integrity = this.inspectIntegritySync();
      if (!integrity.ready) throw fail("REGISTRY_TERMINAL_ATTESTOR_SCHEMA_CORRUPT");
    });
  }

  inspectIntegritySync() {
    const sql = this.ctx.storage.sql;
    const objects = sql.exec(
      "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','trigger')",
    ).toArray();
    const tables = new Set(objects.filter(x => x.type === "table").map(x => x.name));
    const triggers = new Map(objects.filter(x => x.type === "trigger").map(x => [x.name, x.sql]));
    const version = Number(sql.exec(
      "SELECT MAX(version) AS version FROM registry_terminal_attestor_schema_migrations",
    ).one().version ?? 0);
    const missingTables = REQUIRED_TABLES.filter(name => !tables.has(name));
    const missingTriggers = REQUIRED_TRIGGERS.filter(name => !triggers.has(name));
    const invalidTriggers = REQUIRED_TRIGGERS.filter(name =>
      triggers.has(name) && normalizeSql(triggers.get(name)) !== normalizeSql(REQUIRED_TRIGGER_SQL[name]),
    );
    return {
      ready: version === SCHEMA_VERSION && missingTables.length === 0 &&
        missingTriggers.length === 0 && invalidTriggers.length === 0,
      version,
      missingTables,
      missingTriggers,
      invalidTriggers,
    };
  }

  assertIntegritySync() {
    const integrity = this.inspectIntegritySync();
    if (!integrity.ready) throw fail("REGISTRY_TERMINAL_ATTESTOR_SCHEMA_CORRUPT");
    return integrity;
  }

  reserveIssuance({ operationId, evidenceDigest, nowMs, ttlSeconds = TTL_SECONDS } = {}) {
    validateScope({ operationId, evidenceDigest, nowMs, ttlSeconds });
    const sql = this.ctx.storage.sql;
    let result;
    this.ctx.storage.transactionSync(() => {
      this.assertIntegritySync();
      const current = sql.exec(
        "SELECT operation_id, evidence_digest, generation, jti, issued_at, expires_at, " +
        "assertion, assertion_digest, created_at, updated_at " +
        "FROM registry_terminal_attestor_issuance WHERE operation_id=?",
        operationId,
      ).toArray()[0] ?? null;
      if (current && current.evidence_digest !== evidenceDigest) {
        throw fail("REGISTRY_TERMINAL_ATTESTOR_EVIDENCE_CONFLICT");
      }
      if (current && nowMs < Number(current.updated_at)) {
        throw fail("REGISTRY_TERMINAL_ATTESTOR_CLOCK_ROLLBACK");
      }
      if (current && Number(current.expires_at) > nowMs) {
        result = {
          found: true,
          existing: typeof current.assertion === "string",
          generation: Number(current.generation),
          jti: current.jti,
          issuedAt: Number(current.issued_at),
          expiresAt: Number(current.expires_at),
          assertion: current.assertion,
          assertionDigest: current.assertion_digest,
        };
        return;
      }

      const generation = current ? Number(current.generation) + 1 : 1;
      const jti = "rta-" + crypto.randomUUID();
      const expiresAt = nowMs + TTL_SECONDS * 1000;
      if (current) {
        sql.exec(
          "UPDATE registry_terminal_attestor_issuance SET generation=?, jti=?, issued_at=?, expires_at=?, " +
          "assertion=NULL, assertion_digest=NULL, updated_at=? WHERE operation_id=?",
          generation, jti, nowMs, expiresAt, nowMs, operationId,
        );
      } else {
        sql.exec(
          "INSERT INTO registry_terminal_attestor_issuance(" +
          "operation_id, evidence_digest, generation, jti, issued_at, expires_at, assertion, assertion_digest, created_at, updated_at" +
          ") VALUES(?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
          operationId, evidenceDigest, generation, jti, nowMs, expiresAt, nowMs, nowMs,
        );
      }
      appendEvent(sql, {
        operationId, generation, eventType: "RESERVED", evidenceDigest, jti, nowMs,
      });
      result = {
        found: true,
        existing: false,
        generation,
        jti,
        issuedAt: nowMs,
        expiresAt,
        assertion: null,
        assertionDigest: null,
      };
    });
    return result;
  }

  async commitIssuance({
    operationId, evidenceDigest, generation, jti, issuedAt, expiresAt,
    assertion, assertionDigest, nowMs = Date.now(),
  } = {}) {
    validateIssuanceInput({
      operationId, evidenceDigest, generation, jti, issuedAt, expiresAt,
      assertion, assertionDigest, nowMs,
    });
    const actualAssertionDigest = await sha256Canonical({ assertion });
    if (actualAssertionDigest !== assertionDigest) {
      throw fail("REGISTRY_TERMINAL_ATTESTOR_ASSERTION_DIGEST_MISMATCH");
    }
    const sql = this.ctx.storage.sql;
    let result;
    this.ctx.storage.transactionSync(() => {
      this.assertIntegritySync();
      const current = sql.exec(
        "SELECT operation_id, evidence_digest, generation, jti, issued_at, expires_at, assertion, assertion_digest, updated_at " +
        "FROM registry_terminal_attestor_issuance WHERE operation_id=?",
        operationId,
      ).toArray()[0] ?? null;
      if (!current || current.evidence_digest !== evidenceDigest ||
          Number(current.generation) !== generation || current.jti !== jti ||
          Number(current.issued_at) !== issuedAt || Number(current.expires_at) !== expiresAt) {
        throw fail("REGISTRY_TERMINAL_ATTESTOR_RESERVATION_MISMATCH");
      }
      if (nowMs < Number(current.updated_at)) {
        throw fail("REGISTRY_TERMINAL_ATTESTOR_CLOCK_ROLLBACK");
      }
      if (typeof current.assertion === "string") {
        if (current.assertion !== assertion || current.assertion_digest !== assertionDigest) {
          throw fail("REGISTRY_TERMINAL_ATTESTOR_ISSUANCE_CONFLICT");
        }
        result = {
          found: true,
          existing: true,
          assertion: current.assertion,
          assertionDigest: current.assertion_digest,
          jti,
          generation,
          issuedAt,
          expiresAt,
        };
        return;
      }
      sql.exec(
        "UPDATE registry_terminal_attestor_issuance SET assertion=?, assertion_digest=?, updated_at=? " +
        "WHERE operation_id=? AND generation=? AND jti=? AND assertion IS NULL",
        assertion, assertionDigest, nowMs, operationId, generation, jti,
      );
      const persisted = sql.exec(
        "SELECT operation_id, evidence_digest, generation, jti, issued_at, expires_at, assertion, assertion_digest " +
        "FROM registry_terminal_attestor_issuance WHERE operation_id=?",
        operationId,
      ).toArray()[0] ?? null;
      if (!persisted || persisted.operation_id !== operationId ||
          persisted.evidence_digest !== evidenceDigest ||
          Number(persisted.generation) !== generation ||
          persisted.jti !== jti ||
          Number(persisted.issued_at) !== issuedAt ||
          Number(persisted.expires_at) !== expiresAt ||
          persisted.assertion !== assertion ||
          persisted.assertion_digest !== assertionDigest) {
        throw fail("REGISTRY_TERMINAL_ATTESTOR_PERSISTENCE_MISMATCH");
      }
      appendEvent(sql, {
        operationId, generation, eventType: "ISSUED", evidenceDigest, jti, nowMs,
      });
      result = {
        found: true,
        existing: false,
        assertion,
        assertionDigest,
        jti,
        generation,
        issuedAt,
        expiresAt,
      };
    });
    return result;
  }

  getIssuance({ operationId } = {}) {
    this.assertIntegritySync();
    if (typeof operationId !== "string" || !/^op-[a-f0-9]{64}$/.test(operationId)) {
      throw fail("REGISTRY_TERMINAL_ATTESTOR_INPUT_INVALID");
    }
    const row = this.ctx.storage.sql.exec(
      "SELECT operation_id, evidence_digest, generation, jti, issued_at, expires_at, assertion, assertion_digest " +
      "FROM registry_terminal_attestor_issuance WHERE operation_id=?",
      operationId,
    ).toArray()[0] ?? null;
    if (!row) return { found: false };
    return {
      found: true,
      operationId: row.operation_id,
      evidenceDigest: row.evidence_digest,
      generation: Number(row.generation),
      jti: row.jti,
      issuedAt: Number(row.issued_at),
      expiresAt: Number(row.expires_at),
      assertion: row.assertion,
      assertionDigest: row.assertion_digest,
    };
  }
}
