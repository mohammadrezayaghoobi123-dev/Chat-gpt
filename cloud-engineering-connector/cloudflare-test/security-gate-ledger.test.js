import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.SECURITY_GATE_LEDGER.get(env.SECURITY_GATE_LEDGER.idFromName(name));
}

describe("SecurityGateLedger isolated SQLite authority", () => {
  it("initializes a versioned schema and reports readiness", async () => {
    const ledger = ledgerFor("security-gate-schema-v1");
    await expect(ledger.ping()).resolves.toEqual({ ok: true, schemaVersion: 1 });
  });

  it("owns only Security Gate tables and does not reuse business-ledger tables", async () => {
    const ledger = ledgerFor("security-gate-isolation");
    await runInDurableObject(ledger, async instance => {
      expect(instance.constructor.name).toBe("SecurityGateLedger");
      const tables = new Set(instance.ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map(row => row.name));
      expect(tables.has("security_gate_schema_migrations")).toBe(true);
      expect(tables.has("security_gate_requests")).toBe(true);
      expect(tables.has("security_gate_outbox")).toBe(true);
      expect(instance.ctx.storage.sql
        .exec("SELECT version FROM security_gate_schema_migrations")
        .toArray()).toEqual([{ version: 1 }]);
      expect(tables.has("orchestrator_tasks")).toBe(false);
      expect(tables.has("orchestrator_outbox_events")).toBe(false);
    });
  });
});


describe("SecurityGateLedger admission and one-time claim", () => {
  function requestInput(overrides = {}) {
    return {
      requestId: "request-001",
      deliveryId: "delivery-001",
      nonce: "a".repeat(64),
      correlationId: "correlation-001",
      payloadDigest: "a".repeat(64),
      eventId: "outbox-001",
      envelopeDigest: "b".repeat(64),
      expiresAt: Date.now() + 5 * 60 * 1000,
      ...overrides,
    };
  }

  it("atomically persists one issued request and its outbox event", async () => {
    const ledger = ledgerFor("security-gate-atomic-admission");
    const result = await ledger.issueRequest(requestInput());
    expect(result).toMatchObject({
      accepted: true,
      status: "ISSUED",
      requestId: "request-001",
      correlationId: "correlation-001",
      outboxEventId: "outbox-001",
    });
    await runInDurableObject(ledger, async instance => {
      const requests = instance.ctx.storage.sql
        .exec("SELECT request_id, state FROM security_gate_requests")
        .toArray();
      const outbox = instance.ctx.storage.sql
        .exec("SELECT event_id, correlation_id, status FROM security_gate_outbox")
        .toArray();
      expect(requests).toEqual([{ request_id: "request-001", state: "ISSUED" }]);
      expect(outbox).toEqual([{
        event_id: "outbox-001",
        correlation_id: "correlation-001",
        status: "PENDING",
      }]);
    });
  });

  it("rejects duplicate delivery IDs and nonces without creating a second outbox event", async () => {
    const ledger = ledgerFor("security-gate-unique-admission");
    await expect(ledger.issueRequest(requestInput())).resolves.toMatchObject({ accepted: true });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-002",
      deliveryId: "delivery-001",
      nonce: "b".repeat(64),
      correlationId: "correlation-002",
      eventId: "outbox-002",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_DELIVERY" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-003",
      deliveryId: "delivery-003",
      nonce: "a".repeat(64),
      correlationId: "correlation-003",
      eventId: "outbox-003",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_NONCE" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-004",
      deliveryId: "delivery-004",
      nonce: "c".repeat(64),
      correlationId: "correlation-001",
      eventId: "outbox-004",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_CORRELATION" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-005",
      deliveryId: "delivery-005",
      nonce: "d".repeat(64),
      correlationId: "correlation-005",
      eventId: "outbox-001",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_OUTBOX_EVENT" });
    await runInDurableObject(ledger, async instance => {
      expect(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0].count).toBe(1);
      expect(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0].count).toBe(1);
    });
  });

  it("rejects non-hex 32-byte nonces before writing state", async () => {
    const ledger = ledgerFor("security-gate-nonce-canonicality");
    await runInDurableObject(ledger, async instance => {
      expect(() => instance.issueRequest(requestInput({
        nonce: "g".repeat(64),
      }))).toThrow(/nonce/i);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_requests")
        .toArray()[0].count).toBe(0);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_outbox")
        .toArray()[0].count).toBe(0);
    });
  });

  it("rejects expired or overlong signed-request validity windows", async () => {
    const ledger = ledgerFor("security-gate-expiry-admission");
    await runInDurableObject(ledger, async instance => {
      expect(() => instance.issueRequest(requestInput({
        expiresAt: Date.now() - 1,
      }))).toThrow(/expiresAt/i);
      expect(() => instance.issueRequest(requestInput({
        expiresAt: Date.now() + 16 * 60 * 1000,
      }))).toThrow(/expiresAt/i);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_requests")
        .toArray()[0].count).toBe(0);
    });
  });

  it("marks expired unclaimed requests STALE and dead-letters their pending outbox atomically", async () => {
    const ledger = ledgerFor("security-gate-expired-claim");
    await ledger.issueRequest(requestInput({ expiresAt: Date.now() + 100 }));
    await new Promise(resolve => setTimeout(resolve, 150));
    await expect(ledger.claimRequest({
      nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-expired", runAttempt: 1,
    })).resolves.toEqual({ claimed: false, reason: "STALE" });
    await runInDurableObject(ledger, async instance => {
      expect(instance.ctx.storage.sql
        .exec("SELECT state FROM security_gate_requests")
        .toArray()).toEqual([{ state: "STALE" }]);
      expect(instance.ctx.storage.sql
        .exec("SELECT status FROM security_gate_outbox")
        .toArray()).toEqual([{ status: "DEAD_LETTER" }]);
    });
  });

  it("prunes only STALE tombstones after 30 days and preserves unresolved claims", async () => {
    const ledger = ledgerFor("security-gate-stale-retention");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const now = Date.now();
      const old = now - 31 * 24 * 60 * 60 * 1000;
      sql.exec(
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'STALE', NULL, NULL, ?, ?, ?)",
        "old-stale-request", "old-stale-delivery", "1".repeat(64), "old-stale-correlation",
        "a".repeat(64), old + 1, old, old,
      );
      sql.exec(
        "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'DEAD_LETTER', 0, 0, ?, ?)",
        "old-stale-outbox", "old-stale-correlation", "b".repeat(64), old, old,
      );
      sql.exec(
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'CLAIMED', ?, 1, ?, ?, ?)",
        "old-claimed-request", "old-claimed-delivery", "2".repeat(64), "old-claimed-correlation",
        "c".repeat(64), "run-preserve", old + 1, old, old,
      );
      sql.exec(
        "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'DISPATCHED', 1, 0, ?, ?)",
        "old-claimed-outbox", "old-claimed-correlation", "d".repeat(64), old, old,
      );
      expect(instance.pruneStale()).toEqual({ pruned: 1 });
      expect(sql.exec("SELECT request_id FROM security_gate_requests ORDER BY request_id").toArray())
        .toEqual([{ request_id: "old-claimed-request" }]);
      expect(sql.exec("SELECT event_id FROM security_gate_outbox").toArray())
        .toEqual([{ event_id: "old-claimed-outbox" }]);
    });
  });

  it("fails closed at the unresolved-request ceiling without partial writes", async () => {
    const ledger = ledgerFor("security-gate-unresolved-capacity");
    await runInDurableObject(ledger, async instance => {
      for (let index = 0; index < 1000; index += 1) {
        const suffix = String(index);
        const result = instance.issueRequest(requestInput({
          requestId: "capacity-request-" + suffix,
          deliveryId: "capacity-delivery-" + suffix,
          nonce: index.toString(16).padStart(64, "0"),
          correlationId: "capacity-correlation-" + suffix,
          eventId: "capacity-outbox-" + suffix,
        }));
        expect(result.accepted).toBe(true);
      }
      const denied = instance.issueRequest(requestInput({
        requestId: "capacity-request-overflow",
        deliveryId: "capacity-delivery-overflow",
        nonce: "f".repeat(64),
        correlationId: "capacity-correlation-overflow",
        eventId: "capacity-outbox-overflow",
      }));
      expect(denied).toEqual({ accepted: false, reason: "UNRESOLVED_CAPACITY" });
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_requests")
        .toArray()[0].count).toBe(1000);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_outbox")
        .toArray()[0].count).toBe(1000);
    });
  });

  it("fails closed at the retained-row ceiling without evicting tombstones", async () => {
    const ledger = ledgerFor("security-gate-retained-capacity");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      instance.ctx.storage.transactionSync(() => {
        for (let index = 0; index < 10_000; index += 1) {
          const suffix = String(index);
          const nonce = index.toString(16).padStart(64, "0");
          const correlationId = "retained-correlation-" + suffix;
          sql.exec(
            "INSERT INTO security_gate_requests (request_id, delivery_id, nonce, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'STALE', NULL, NULL, 2, 1, ?)",
            "retained-request-" + suffix,
            "retained-delivery-" + suffix,
            nonce,
            correlationId,
            "a".repeat(64),
            Date.now(),
          );
          sql.exec(
            "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, 'DEAD_LETTER', 0, 0, 1, ?)",
            "retained-outbox-" + suffix,
            correlationId,
            "b".repeat(64),
            Date.now(),
          );
        }
      });
      const denied = instance.issueRequest(requestInput({
        requestId: "retained-overflow-request",
        deliveryId: "retained-overflow-delivery",
        nonce: "f".repeat(64),
        correlationId: "retained-overflow-correlation",
        eventId: "retained-overflow-outbox",
      }));
      expect(denied).toEqual({ accepted: false, reason: "RETAINED_CAPACITY" });
      expect(sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0].count).toBe(10_000);
      expect(sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0].count).toBe(10_000);
    });
  });

  it("allows exactly one competing workflow run to claim a nonce", async () => {
    const ledger = ledgerFor("security-gate-competing-claims");
    await ledger.issueRequest(requestInput());
    const results = await Promise.all([
      ledger.claimRequest({ nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-100", runAttempt: 1 }),
      ledger.claimRequest({ nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-200", runAttempt: 1 }),
    ]);
    expect(results.filter(result => result.claimed)).toHaveLength(1);
    expect(results.filter(result => result.reason === "REPLAY")).toHaveLength(1);
  });

  it("treats the same run and attempt as idempotent but rejects a different attempt", async () => {
    const ledger = ledgerFor("security-gate-claim-idempotency");
    await ledger.issueRequest(requestInput());
    const first = await ledger.claimRequest({
      nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-300", runAttempt: 1,
    });
    const retry = await ledger.claimRequest({
      nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-300", runAttempt: 1,
    });
    const changedAttempt = await ledger.claimRequest({
      nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-300", runAttempt: 2,
    });
    expect(first).toMatchObject({ claimed: true, idempotent: false });
    expect(retry).toMatchObject({ claimed: true, idempotent: true });
    expect(changedAttempt).toEqual({ claimed: false, reason: "REPLAY" });
  });

  it("does not claim a request when its correlation binding does not match", async () => {
    const ledger = ledgerFor("security-gate-claim-binding");
    await ledger.issueRequest(requestInput());
    await expect(ledger.claimRequest({
      nonce: "a".repeat(64), correlationId: "correlation-other", runId: "run-400", runAttempt: 1,
    })).resolves.toEqual({ claimed: false, reason: "CLAIM_BINDING_MISMATCH" });
    await expect(ledger.claimRequest({
      nonce: "a".repeat(64), correlationId: "correlation-001", runId: "run-400", runAttempt: 1,
    })).resolves.toMatchObject({ claimed: true, idempotent: false });
  });
});
