import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function ledgerFor(name) {
  return env.SECURITY_GATE_LEDGER.get(env.SECURITY_GATE_LEDGER.idFromName(name));
}

describe("SecurityGateLedger isolated SQLite authority", () => {
  it("initializes a versioned schema and reports readiness", async () => {
    const ledger = ledgerFor("security-gate-schema-v2");
    await expect(ledger.ping()).resolves.toEqual({ ok: true, schemaVersion: 2 });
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
      const requestColumns = instance.ctx.storage.sql
        .exec("PRAGMA table_info(security_gate_requests)")
        .toArray()
        .map(row => row.name);
      expect(requestColumns).toContain("nonce_hash");
      expect(requestColumns).not.toContain("nonce");
      expect(instance.ctx.storage.sql
        .exec("SELECT version FROM security_gate_schema_migrations ORDER BY version")
        .toArray()).toEqual([{ version: 1 }, { version: 2 }]);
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
      nonceHash: "a".repeat(64),
      correlationId: "correlation-001",
      payloadDigest: "a".repeat(64),
      eventId: "outbox-001",
      envelopeDigest: "7796dd656809e8388cfcd0d37fdb7ff84c97ca1f90b94f8f54c7b798eafdb681",
      envelope: "mbtg1.test.payload.signature",
      expiresAt: Date.now() + 5 * 60 * 1000,
      ...overrides,
    };
  }

  it("rejects an envelope digest that does not match the persisted signed bytes", async () => {
    const ledger = ledgerFor("security-gate-envelope-digest");
    await runInDurableObject(ledger, async instance => {
      await expect(Promise.resolve().then(() => instance.issueRequest(requestInput({
        envelopeDigest: "b".repeat(64),
      })))).rejects.toThrow(/envelopeDigest/i);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_requests")
        .toArray()[0].count).toBe(0);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_outbox")
        .toArray()[0].count).toBe(0);
    });
  });

  it("fails closed when a versioned schema is missing a required table", async () => {
    const ledger = ledgerFor("security-gate-schema-corruption");
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec("DROP TABLE security_gate_outbox");
      await expect(instance.ensureSchema()).rejects.toThrow(/schema integrity/i);
    });
  });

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

  it("stores only the nonce hash and rejects raw nonce input", async () => {
    const ledger = ledgerFor("security-gate-nonce-hash-at-rest");
    const rawNonce = "b".repeat(64);
    const nonceHash = "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb";
    const input = requestInput({
      nonceHash,
      envelope: "mbtg1.test." + nonceHash + ".signature",
      envelopeDigest: "402560a50246185a18beac577e0d988e908f4d23e3d328bb80d809c8bbb5d31c",
    });
    await expect(Promise.resolve().then(() => ledger.issueRequest({ ...input, nonce: rawNonce })))
      .rejects.toThrow(/raw nonce/i);
    await ledger.issueRequest(input);
    await runInDurableObject(ledger, async instance => {
      const stored = instance.ctx.storage.sql
        .exec("SELECT nonce_hash FROM security_gate_requests WHERE request_id = ?", input.requestId)
        .toArray();
      expect(stored).toEqual([{ nonce_hash: nonceHash }]);
      expect(JSON.stringify(stored)).not.toContain(rawNonce);
      const outbox = instance.ctx.storage.sql
        .exec("SELECT envelope FROM security_gate_outbox WHERE event_id = ?", input.eventId)
        .toArray();
      expect(JSON.stringify(outbox)).not.toContain(rawNonce);
      const columns = instance.ctx.storage.sql
        .exec("PRAGMA table_info(security_gate_requests)")
        .toArray()
        .map(row => row.name);
      expect(columns).toContain("nonce_hash");
      expect(columns).not.toContain("nonce");
    });
    await expect(ledger.claimRequest({
      nonceHash,
      correlationId: input.correlationId,
      runId: "run-hash-at-rest",
      runAttempt: 1,
    })).resolves.toMatchObject({ claimed: true, idempotent: false });
    await expect(Promise.resolve().then(() => ledger.claimRequest({
      nonce: rawNonce,
      correlationId: input.correlationId,
      runId: "run-raw-nonce-rejected",
      runAttempt: 1,
    }))).rejects.toThrow(/raw nonce/i);
  });

  it("migrates an empty version-one schema to nonce_hash without retaining a plaintext column", async () => {
    const ledger = ledgerFor("security-gate-empty-v1-migration");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("ALTER TABLE security_gate_requests RENAME COLUMN nonce_hash TO nonce");
      sql.exec("DELETE FROM security_gate_schema_migrations WHERE version = 2");
      await expect(instance.ensureSchema()).resolves.toBe(2);
      const columns = sql.exec("PRAGMA table_info(security_gate_requests)").toArray().map(row => row.name);
      expect(columns).toContain("nonce_hash");
      expect(columns).not.toContain("nonce");
      expect(sql.exec("SELECT version FROM security_gate_schema_migrations ORDER BY version").toArray())
        .toEqual([{ version: 1 }, { version: 2 }]);
    });
  });

  it("fails closed when version-one rows exist because their signed envelopes may contain raw nonces", async () => {
    const ledger = ledgerFor("security-gate-populated-v1-migration");
    const input = requestInput({
      requestId: "migration-request",
      deliveryId: "migration-delivery",
      nonceHash: "e".repeat(64),
      correlationId: "migration-correlation",
      eventId: "migration-outbox",
    });
    await ledger.issueRequest(input);
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("ALTER TABLE security_gate_requests RENAME COLUMN nonce_hash TO nonce");
      sql.exec("DELETE FROM security_gate_schema_migrations WHERE version = 2");
      await expect(instance.ensureSchema()).rejects.toThrow(/reissue/i);
      const columns = sql.exec("PRAGMA table_info(security_gate_requests)").toArray().map(row => row.name);
      expect(columns).toContain("nonce");
      expect(columns).not.toContain("nonce_hash");
      expect(sql.exec("SELECT state FROM security_gate_requests WHERE request_id = ?", input.requestId).toArray())
        .toEqual([{ state: "ISSUED" }]);
      expect(sql.exec("SELECT status FROM security_gate_outbox WHERE event_id = ?", input.eventId).toArray())
        .toEqual([{ status: "PENDING" }]);
    });
  });

  it("rejects duplicate delivery IDs and nonces without creating a second outbox event", async () => {
    const ledger = ledgerFor("security-gate-unique-admission");
    await expect(ledger.issueRequest(requestInput())).resolves.toMatchObject({ accepted: true });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-002",
      deliveryId: "delivery-001",
      nonceHash: "b".repeat(64),
      correlationId: "correlation-002",
      eventId: "outbox-002",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_DELIVERY" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-003",
      deliveryId: "delivery-003",
      nonceHash: "a".repeat(64),
      correlationId: "correlation-003",
      eventId: "outbox-003",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_NONCE" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-004",
      deliveryId: "delivery-004",
      nonceHash: "c".repeat(64),
      correlationId: "correlation-001",
      eventId: "outbox-004",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_CORRELATION" });
    await expect(ledger.issueRequest(requestInput({
      requestId: "request-005",
      deliveryId: "delivery-005",
      nonceHash: "d".repeat(64),
      correlationId: "correlation-005",
      eventId: "outbox-001",
    }))).resolves.toEqual({ accepted: false, reason: "DUPLICATE_OUTBOX_EVENT" });
    await runInDurableObject(ledger, async instance => {
      expect(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0].count).toBe(1);
      expect(instance.ctx.storage.sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0].count).toBe(1);
    });
  });

  it("rejects malformed nonce hashes before writing state", async () => {
    const ledger = ledgerFor("security-gate-nonce-canonicality");
    await runInDurableObject(ledger, async instance => {
      await expect(Promise.resolve().then(() => instance.issueRequest(requestInput({
        nonceHash: "g".repeat(64),
      })))).rejects.toThrow(/nonce/i);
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
      await expect(Promise.resolve().then(() => instance.issueRequest(requestInput({
        expiresAt: Date.now() - 1,
      })))).rejects.toThrow(/expiresAt/i);
      await expect(Promise.resolve().then(() => instance.issueRequest(requestInput({
        expiresAt: Date.now() + 16 * 60 * 1000,
      })))).rejects.toThrow(/expiresAt/i);
      expect(instance.ctx.storage.sql
        .exec("SELECT COUNT(*) AS count FROM security_gate_requests")
        .toArray()[0].count).toBe(0);
    });
  });

  it("marks expired unclaimed requests STALE and dead-letters their pending outbox atomically", async () => {
    const ledger = ledgerFor("security-gate-expired-claim");
    const nonceHash = "a".repeat(64);
    await ledger.issueRequest(requestInput({ expiresAt: Date.now() + 5 * 60 * 1000 }));
    let expiresAt;
    await runInDurableObject(ledger, async instance => {
      const row = instance.ctx.storage.sql
        .exec("SELECT created_at FROM security_gate_requests WHERE nonce_hash = ?", nonceHash)
        .toArray()[0];
      expect(row).toBeDefined();
      expiresAt = row.created_at + 1;
      const updated = instance.ctx.storage.sql.exec(
        "UPDATE security_gate_requests SET expires_at = ? WHERE nonce_hash = ? AND state = 'ISSUED' RETURNING nonce_hash",
        expiresAt, nonceHash,
      ).toArray();
      expect(updated).toEqual([{ nonce_hash: nonceHash }]);
    });
    while (Date.now() <= expiresAt) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    await expect(ledger.claimRequest({
      nonceHash, correlationId: "correlation-001", runId: "run-expired", runAttempt: 1,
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
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce_hash, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'STALE', NULL, NULL, ?, ?, ?)",
        "old-stale-request", "old-stale-delivery", "1".repeat(64), "old-stale-correlation",
        "a".repeat(64), old + 1, old, old,
      );
      sql.exec(
        "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, envelope, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'DEAD_LETTER', 0, 0, ?, ?)",
        "old-stale-outbox", "old-stale-correlation", "b".repeat(64), "mbtg1.test.payload.signature", old, old,
      );
      sql.exec(
        "INSERT INTO security_gate_requests (request_id, delivery_id, nonce_hash, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'CLAIMED', ?, 1, ?, ?, ?)",
        "old-claimed-request", "old-claimed-delivery", "2".repeat(64), "old-claimed-correlation",
        "c".repeat(64), "run-preserve", old + 1, old, old,
      );
      sql.exec(
        "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, envelope, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'DISPATCHED', 1, 0, ?, ?)",
        "old-claimed-outbox", "old-claimed-correlation", "d".repeat(64), "mbtg1.test.payload.signature", old, old,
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
        const result = await instance.issueRequest(requestInput({
          requestId: "capacity-request-" + suffix,
          deliveryId: "capacity-delivery-" + suffix,
          nonceHash: index.toString(16).padStart(64, "0"),
          correlationId: "capacity-correlation-" + suffix,
          eventId: "capacity-outbox-" + suffix,
        }));
        expect(result.accepted).toBe(true);
      }
      const denied = await instance.issueRequest(requestInput({
        requestId: "capacity-request-overflow",
        deliveryId: "capacity-delivery-overflow",
        nonceHash: "f".repeat(64),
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
          const nonceHash = index.toString(16).padStart(64, "0");
          const correlationId = "retained-correlation-" + suffix;
          sql.exec(
            "INSERT INTO security_gate_requests (request_id, delivery_id, nonce_hash, correlation_id, payload_digest, state, claimed_run_id, claimed_run_attempt, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'STALE', NULL, NULL, 2, 1, ?)",
            "retained-request-" + suffix,
            "retained-delivery-" + suffix,
            nonceHash,
            correlationId,
            "a".repeat(64),
            Date.now(),
          );
          sql.exec(
            "INSERT INTO security_gate_outbox (event_id, correlation_id, envelope_digest, envelope, status, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'DEAD_LETTER', 0, 0, 1, ?)",
            "retained-outbox-" + suffix,
            correlationId,
            "b".repeat(64),
            "mbtg1.test.payload.signature",
            Date.now(),
          );
        }
      });
      const denied = await instance.issueRequest(requestInput({
        requestId: "retained-overflow-request",
        deliveryId: "retained-overflow-delivery",
        nonceHash: "f".repeat(64),
        correlationId: "retained-overflow-correlation",
        eventId: "retained-overflow-outbox",
      }));
      expect(denied).toEqual({ accepted: false, reason: "RETAINED_CAPACITY" });
      expect(sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0].count).toBe(10_000);
      expect(sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0].count).toBe(10_000);
    });
  });

  it("records successful dispatch when the workflow claims before the dispatcher result is persisted", async () => {
    const ledger = ledgerFor("security-gate-claim-before-dispatch-result");
    const input = requestInput();
    await ledger.issueRequest(input);
    const lease = await ledger.leaseOutbox({ workerId: "dispatcher-claim-race" });
    expect(lease).toMatchObject({ leased: true, leaseGeneration: 1 });

    await expect(ledger.claimRequest({
      nonceHash: input.nonceHash,
      correlationId: input.correlationId,
      runId: "run-claim-race",
      runAttempt: 1,
    })).resolves.toMatchObject({ claimed: true, idempotent: false });

    await expect(ledger.recordOutboxDispatchResult({
      eventId: lease.eventId,
      leaseOwner: lease.leaseOwner,
      leaseGeneration: lease.leaseGeneration,
      outcome: "DISPATCHED",
    })).resolves.toMatchObject({ recorded: true, status: "DISPATCHED" });

    await runInDurableObject(ledger, async instance => {
      expect(instance.ctx.storage.sql
        .exec("SELECT state FROM security_gate_requests WHERE correlation_id = ?", input.correlationId)
        .toArray()).toEqual([{ state: "CLAIMED" }]);
      expect(instance.ctx.storage.sql
        .exec("SELECT status, lease_owner, lease_until FROM security_gate_outbox WHERE event_id = ?", lease.eventId)
        .toArray()).toEqual([{ status: "DISPATCHED", lease_owner: null, lease_until: 0 }]);
    });
  });

  it("leases the exact signed envelope and persists bounded transient retry state", async () => {
    const ledger = ledgerFor("security-gate-outbox-retry");
    const input = requestInput();
    await ledger.issueRequest(input);
    const lease = await ledger.leaseOutbox({ workerId: "dispatcher-a" });
    expect(lease).toMatchObject({
      leased: true,
      eventId: "outbox-001",
      correlationId: "correlation-001",
      envelope: input.envelope,
      attempts: 1,
      leaseOwner: "dispatcher-a",
      leaseGeneration: 1,
    });
    expect(lease.leaseUntil - Date.now()).toBeGreaterThan(0);
    expect(lease.leaseUntil - Date.now()).toBeLessThanOrEqual(5 * 60 * 1000);
    const recorded = await ledger.recordOutboxDispatchResult({
      eventId: "outbox-001",
      leaseOwner: "dispatcher-a",
      leaseGeneration: lease.leaseGeneration,
      outcome: "TRANSIENT_FAILURE",
      errorCode: "GITHUB_503",
    });
    expect(recorded).toMatchObject({ recorded: true, status: "RETRY_WAIT", attempts: 1 });
    await runInDurableObject(ledger, async instance => {
      const row = instance.ctx.storage.sql
        .exec("SELECT status, attempts, next_attempt_at, envelope, lease_owner FROM security_gate_outbox")
        .toArray()[0];
      expect(row.status).toBe("RETRY_WAIT");
      expect(row.attempts).toBe(1);
      expect(row.next_attempt_at).toBeGreaterThan(Date.now());
      expect(row.next_attempt_at).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
      expect(row.envelope).toBe(input.envelope);
      expect(row.lease_owner).toBeNull();
    });
    await expect(ledger.leaseOutbox({ workerId: "dispatcher-b" }))
      .resolves.toEqual({ leased: false, reason: "NO_DUE_EVENT" });
  });

  it("rejects stale lease owners after a lease expires and is reclaimed", async () => {
    const ledger = ledgerFor("security-gate-outbox-lease-fencing");
    await ledger.issueRequest(requestInput());
    const first = await ledger.leaseOutbox({ workerId: "dispatcher-old" });
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE security_gate_outbox SET lease_until = ? WHERE event_id = ?",
        Date.now() - 1,
        "outbox-001",
      );
    });
    await expect(ledger.recordOutboxDispatchResult({
      eventId: "outbox-001",
      leaseOwner: "dispatcher-old",
      leaseGeneration: first.leaseGeneration,
      outcome: "DISPATCHED",
    })).resolves.toEqual({ recorded: false, reason: "LEASE_MISMATCH" });
    const second = await ledger.leaseOutbox({ workerId: "dispatcher-new" });
    expect(second).toMatchObject({
      leased: true,
      eventId: "outbox-001",
      attempts: 2,
      leaseOwner: "dispatcher-new",
      leaseGeneration: first.leaseGeneration + 1,
      envelope: "mbtg1.test.payload.signature",
    });
    await expect(ledger.recordOutboxDispatchResult({
      eventId: "outbox-001",
      leaseOwner: "dispatcher-old",
      leaseGeneration: first.leaseGeneration,
      outcome: "DISPATCHED",
    })).resolves.toEqual({ recorded: false, reason: "LEASE_MISMATCH" });
    await expect(ledger.recordOutboxDispatchResult({
      eventId: "outbox-001",
      leaseOwner: "dispatcher-new",
      leaseGeneration: second.leaseGeneration,
      outcome: "DISPATCHED",
    })).resolves.toMatchObject({ recorded: true, status: "DISPATCHED" });
  });

  it("dead-letters transient dispatch failures at the eighth attempt", async () => {
    const ledger = ledgerFor("security-gate-outbox-attempt-ceiling");
    await ledger.issueRequest(requestInput());
    const lease = await ledger.leaseOutbox({ workerId: "dispatcher-attempt-ceiling" });
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE security_gate_outbox SET attempts = 8 WHERE event_id = ?",
        "outbox-001",
      );
    });
    await expect(ledger.recordOutboxDispatchResult({
      eventId: "outbox-001",
      leaseOwner: "dispatcher-attempt-ceiling",
      leaseGeneration: lease.leaseGeneration,
      outcome: "TRANSIENT_FAILURE",
      errorCode: "GITHUB_TIMEOUT",
    })).resolves.toMatchObject({ recorded: true, status: "DEAD_LETTER", attempts: 8 });
    await expect(ledger.leaseOutbox({ workerId: "dispatcher-final" }))
      .resolves.toEqual({ leased: false, reason: "NO_DUE_EVENT" });
  });

  it("dead-letters permanent dispatch failures without retrying", async () => {
    const ledger = ledgerFor("security-gate-outbox-permanent-failure");
    await ledger.issueRequest(requestInput());
    const lease = await ledger.leaseOutbox({ workerId: "dispatcher-permanent" });
    await expect(ledger.recordOutboxDispatchResult({
      eventId: "outbox-001",
      leaseOwner: "dispatcher-permanent",
      leaseGeneration: lease.leaseGeneration,
      outcome: "PERMANENT_FAILURE",
      errorCode: "APP_PERMISSION_DENIED",
    })).resolves.toMatchObject({ recorded: true, status: "DEAD_LETTER" });
  });

  it("allows exactly one competing workflow run to claim a nonce", async () => {
    const ledger = ledgerFor("security-gate-competing-claims");
    await ledger.issueRequest(requestInput());
    const results = await Promise.all([
      ledger.claimRequest({ nonceHash: "a".repeat(64), correlationId: "correlation-001", runId: "run-100", runAttempt: 1 }),
      ledger.claimRequest({ nonceHash: "a".repeat(64), correlationId: "correlation-001", runId: "run-200", runAttempt: 1 }),
    ]);
    expect(results.filter(result => result.claimed)).toHaveLength(1);
    expect(results.filter(result => result.reason === "REPLAY")).toHaveLength(1);
  });

  it("treats the same run and attempt as idempotent but rejects a different attempt", async () => {
    const ledger = ledgerFor("security-gate-claim-idempotency");
    await ledger.issueRequest(requestInput());
    const first = await ledger.claimRequest({
      nonceHash: "a".repeat(64), correlationId: "correlation-001", runId: "run-300", runAttempt: 1,
    });
    const retry = await ledger.claimRequest({
      nonceHash: "a".repeat(64), correlationId: "correlation-001", runId: "run-300", runAttempt: 1,
    });
    const changedAttempt = await ledger.claimRequest({
      nonceHash: "a".repeat(64), correlationId: "correlation-001", runId: "run-300", runAttempt: 2,
    });
    expect(first).toMatchObject({ claimed: true, idempotent: false });
    expect(retry).toMatchObject({ claimed: true, idempotent: true });
    expect(changedAttempt).toEqual({ claimed: false, reason: "REPLAY" });
  });

  it("does not claim a request when its correlation binding does not match", async () => {
    const ledger = ledgerFor("security-gate-claim-binding");
    await ledger.issueRequest(requestInput());
    await expect(ledger.claimRequest({
      nonceHash: "a".repeat(64), correlationId: "correlation-other", runId: "run-400", runAttempt: 1,
    })).resolves.toEqual({ claimed: false, reason: "CLAIM_BINDING_MISMATCH" });
    await expect(ledger.claimRequest({
      nonceHash: "a".repeat(64), correlationId: "correlation-001", runId: "run-400", runAttempt: 1,
    })).resolves.toMatchObject({ claimed: true, idempotent: false });
  });
});
