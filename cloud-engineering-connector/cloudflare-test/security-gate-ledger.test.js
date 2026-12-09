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
      nonce: "A".repeat(43),
      correlationId: "correlation-001",
      payloadDigest: "a".repeat(64),
      eventId: "outbox-001",
      envelopeDigest: "b".repeat(64),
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
      nonce: "B".repeat(42) + "A",
      correlationId: "correlation-002",
      eventId: "outbox-002",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_DELIVERY" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-003",
      deliveryId: "delivery-003",
      nonce: "A".repeat(43),
      correlationId: "correlation-003",
      eventId: "outbox-003",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_NONCE" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-004",
      deliveryId: "delivery-004",
      nonce: "C".repeat(42) + "E",
      correlationId: "correlation-001",
      eventId: "outbox-004",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_CORRELATION" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-005",
      deliveryId: "delivery-005",
      nonce: "D".repeat(42) + "I",
      correlationId: "correlation-005",
      eventId: "outbox-001",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_OUTBOX_EVENT" });
    await runInDurableObject(ledger, async instance => {
      expect(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0].count).toBe(1);
      expect(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0].count).toBe(1);
    });
  });

  it("rejects non-canonical 32-byte base64url nonces before writing state", async () => {
    const ledger = ledgerFor("security-gate-nonce-canonicality");
    await runInDurableObject(ledger, async instance => {
      expect(() => instance.issueRequest(requestInput({
        nonce: "A".repeat(42) + "B",
      }))).toThrow(/nonce/i);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_requests")
        .toArray()[0].count).toBe(0);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_outbox")
        .toArray()[0].count).toBe(0);
    });
  });

  it("allows exactly one competing workflow run to claim a nonce", async () => {
    const ledger = ledgerFor("security-gate-competing-claims");
    await ledger.issueRequest(requestInput());
    const results = await Promise.all([
      ledger.claimRequest({ nonce: "A".repeat(43), correlationId: "correlation-001", runId: "run-100", runAttempt: 1 }),
      ledger.claimRequest({ nonce: "A".repeat(43), correlationId: "correlation-001", runId: "run-200", runAttempt: 1 }),
    ]);
    expect(results.filter(result => result.claimed)).toHaveLength(1);
    expect(results.filter(result => result.reason === "REPLAY")).toHaveLength(1);
  });

  it("treats the same run and attempt as idempotent but rejects a different attempt", async () => {
    const ledger = ledgerFor("security-gate-claim-idempotency");
    await ledger.issueRequest(requestInput());
    const first = await ledger.claimRequest({
      nonce: "A".repeat(43), correlationId: "correlation-001", runId: "run-300", runAttempt: 1,
    });
    const retry = await ledger.claimRequest({
      nonce: "A".repeat(43), correlationId: "correlation-001", runId: "run-300", runAttempt: 1,
    });
    const changedAttempt = await ledger.claimRequest({
      nonce: "A".repeat(43), correlationId: "correlation-001", runId: "run-300", runAttempt: 2,
    });
    expect(first).toMatchObject({ claimed: true, idempotent: false });
    expect(retry).toMatchObject({ claimed: true, idempotent: true });
    expect(changedAttempt).toEqual({ claimed: false, reason: "REPLAY" });
  });

  it("does not claim a request when its correlation binding does not match", async () => {
    const ledger = ledgerFor("security-gate-claim-binding");
    await ledger.issueRequest(requestInput());
    await expect(ledger.claimRequest({
      nonce: "A".repeat(43), correlationId: "correlation-other", runId: "run-400", runAttempt: 1,
    })).resolves.toEqual({ claimed: false, reason: "CLAIM_BINDING_MISMATCH" });
    await expect(ledger.claimRequest({
      nonce: "A".repeat(43), correlationId: "correlation-001", runId: "run-400", runAttempt: 1,
    })).resolves.toMatchObject({ claimed: true, idempotent: false });
  });
});
