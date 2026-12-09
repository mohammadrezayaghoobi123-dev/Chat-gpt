import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

const NOW = 1_800_000_000_000;
const SHA40_A = "a".repeat(40);
const SHA40_B = "b".repeat(40);
const SHA256_A = "c".repeat(64);
const ENVELOPE = "mbtg1.key-01.eyJ4IjoxfQ.c2lnbmF0dXJl";

function ledgerFor(name) {
  return env.SECURITY_GATE_LEDGER.get(env.SECURITY_GATE_LEDGER.idFromName(name));
}

function admission(overrides = {}) {
  return {
    deliveryId: "delivery-00000001",
    nonce: "nonce-00000000000000000001",
    correlationId: "correlation-00000001",
    repositoryId: "1398846697",
    pullRequestNumber: 628,
    baseSha: SHA40_A,
    headSha: SHA40_B,
    policyId: "trusted-pr-policy-v1",
    policyDigest: SHA256_A,
    signedEnvelope: ENVELOPE,
    now: NOW,
    expiresAt: NOW + 300_000,
    ...overrides,
  };
}

function claim(overrides = {}) {
  return {
    nonce: "nonce-00000000000000000001",
    runId: "run-00000001",
    runAttempt: 1,
    runnerRepositoryId: "987654321",
    workflowSha: SHA40_A,
    now: NOW + 1_000,
    ...overrides,
  };
}

describe("SecurityGateLedger isolated staging binding", () => {
  it("exposes a dedicated binding distinct from the business OrchestratorLedger", () => {
    expect(env.SECURITY_GATE_LEDGER).toBeDefined();
    expect(env.ORCHESTRATOR_LEDGER).toBeDefined();
    expect(env.SECURITY_GATE_LEDGER).not.toBe(env.ORCHESTRATOR_LEDGER);
  });

  it("initializes only its versioned Security Gate schema", async () => {
    const ledger = ledgerFor("security-gate-schema-v1");
    await expect(ledger.ping()).resolves.toEqual({ ok: true, schemaVersion: 1 });
    await runInDurableObject(ledger, async instance => {
      const tables = new Set(instance.ctx.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray().map(row => row.name));
      expect(tables.has("security_gate_schema_migrations")).toBe(true);
      expect(tables.has("security_gate_requests")).toBe(true);
      expect(tables.has("security_gate_outbox")).toBe(true);
      expect(tables.has("orchestrator_tasks")).toBe(false);
      expect(tables.has("orchestrator_github_webhook_deliveries")).toBe(false);
      const migration = instance.ctx.storage.sql
        .exec("SELECT version FROM security_gate_schema_migrations")
        .toArray();
      expect(migration).toEqual([{ version: 1 }]);
      const uniqueColumns = instance.ctx.storage.sql
        .exec("PRAGMA index_list('security_gate_requests')")
        .toArray()
        .filter(index => Number(index.unique) === 1)
        .flatMap(index => instance.ctx.storage.sql
          .exec("PRAGMA index_info('" + index.name + "')")
          .toArray().map(column => column.name));
      for (const column of ["delivery_id", "nonce", "correlation_id"]) {
        expect(uniqueColumns).toContain(column);
      }
    });
  });
});

describe("SecurityGateLedger atomic admission", () => {
  it("persists one request and its outbox row atomically and treats an exact webhook retry as idempotent", async () => {
    const ledger = ledgerFor("security-gate-admission-idempotency");
    await runInDurableObject(ledger, async instance => {
      await expect(instance.admitRequest(admission({ correlationId: "c".repeat(154) })))
        .rejects.toMatchObject({ code: "INVALID_INPUT" });
    });
    const first = await ledger.admitRequest(admission());
    expect(first).toMatchObject({ status: "ISSUED", requestId: "correlation-00000001", outboxId: "outbox:correlation-00000001" });
    expect(first.envelopeSha256).toMatch(/^[a-f0-9]{64}$/);

    const replay = await ledger.admitRequest(admission());
    expect(replay).toMatchObject({ status: "DUPLICATE", requestId: first.requestId, outboxId: first.outboxId });

    await expect(ledger.admitRequest(admission({
      signedEnvelope: "mbtg1.key-01.eyJ4IjoyfQ.c2lnbmF0dXJl",
    }))).resolves.toMatchObject({ status: "CONFLICT", reason: "DELIVERY_ID_CONFLICT" });

    await expect(ledger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "ISSUED", correlationId: "correlation-00000001" });
    await expect(ledger.getOutbox({ outboxId: first.outboxId }))
      .resolves.toMatchObject({ state: "READY", attempts: 0, correlationId: "correlation-00000001" });
  });

  it("rejects nonce and correlation reuse across different webhook deliveries", async () => {
    const ledger = ledgerFor("security-gate-unique-constraints");
    await ledger.admitRequest(admission());
    await expect(ledger.admitRequest(admission({
      deliveryId: "delivery-00000002",
      correlationId: "correlation-00000002",
    }))).resolves.toMatchObject({ status: "REPLAY", reason: "NONCE_REPLAY" });
    await expect(ledger.admitRequest(admission({
      deliveryId: "delivery-00000003",
      nonce: "nonce-00000000000000000003",
    }))).resolves.toMatchObject({ status: "CONFLICT", reason: "CORRELATION_CONFLICT" });
  });

  it("rolls back the request row if the paired outbox insert fails", async () => {
    const ledger = ledgerFor("security-gate-admission-rollback");
    await runInDurableObject(ledger, async instance => {
      const sql = instance.ctx.storage.sql;
      const originalExec = sql.exec.bind(sql);
      const spy = vi.spyOn(sql, "exec").mockImplementation((statement, ...args) => {
        if (String(statement).includes("INSERT INTO security_gate_outbox")) {
          throw new Error("injected outbox insert failure");
        }
        return originalExec(statement, ...args);
      });
      await expect(instance.admitRequest(admission())).rejects.toThrow("injected outbox insert failure");
      spy.mockRestore();
      expect(sql.exec("SELECT COUNT(*) AS count FROM security_gate_requests").toArray()[0].count).toBe(0);
      expect(sql.exec("SELECT COUNT(*) AS count FROM security_gate_outbox").toArray()[0].count).toBe(0);
    });
  });
});

describe("SecurityGateLedger one-time replay claim", () => {
  it("allows exactly one run attempt and makes the winning run idempotent", async () => {
    const ledger = ledgerFor("security-gate-one-time-claim");
    await ledger.admitRequest(admission());
    const results = await Promise.all([
      ledger.claimRequest(claim({ runId: "run-00000001" })),
      ledger.claimRequest(claim({ runId: "run-00000002" })),
    ]);
    expect(results.filter(result => result.status === "CLAIMED")).toHaveLength(1);
    expect(results.filter(result => result.status === "REPLAY")).toHaveLength(1);
    const winner = results.find(result => result.status === "CLAIMED");
    const replay = await ledger.claimRequest(claim({ runId: winner.runId }));
    expect(replay).toMatchObject({ status: "IDEMPOTENT", runId: winner.runId, runAttempt: 1 });
    expect(await ledger.claimRequest(claim({ runId: "run-00000003" }))).toMatchObject({ status: "REPLAY" });
  });

  it("marks an expired, unclaimed request STALE and never claims it", async () => {
    const ledger = ledgerFor("security-gate-expired-claim");
    await ledger.admitRequest(admission({ expiresAt: NOW + 1_000 }));
    await expect(ledger.claimRequest(claim({ now: NOW + 1_000 }))).resolves.toMatchObject({ status: "STALE" });
    await expect(ledger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "STALE" });
  });
});

describe("SecurityGateLedger durable outbox fencing", () => {
  it("leases once, fences an expired worker, and completes only the current lease generation", async () => {
    const ledger = ledgerFor("security-gate-outbox-fencing");
    await ledger.admitRequest(admission());
    const first = await ledger.claimOutbox({ workerId: "dispatcher-0001", now: NOW, leaseMs: 100 });
    expect(first).toMatchObject({ state: "LEASED", attempts: 1, leaseGeneration: 1, signedEnvelope: ENVELOPE });
    await expect(ledger.claimOutbox({ workerId: "dispatcher-0002", now: NOW + 50, leaseMs: 100 })).resolves.toBeNull();

    const second = await ledger.claimOutbox({ workerId: "dispatcher-0002", now: NOW + 100, leaseMs: 100 });
    expect(second).toMatchObject({ state: "LEASED", attempts: 2, leaseGeneration: 2 });
    await expect(ledger.completeOutbox({
      outboxId: first.outboxId, workerId: "dispatcher-0001", leaseGeneration: 1, now: NOW + 101,
    })).resolves.toMatchObject({ completed: false, reason: "LEASE_LOST" });
    await expect(ledger.completeOutbox({
      outboxId: second.outboxId, workerId: "dispatcher-0002", leaseGeneration: 2, now: NOW + 101,
    })).resolves.toMatchObject({ completed: true });
    await expect(ledger.getOutbox({ outboxId: second.outboxId })).resolves.toMatchObject({ state: "DISPATCHED" });
  });

  it("persists retry scheduling and dead-letters after the configured attempt ceiling", async () => {
    const ledger = ledgerFor("security-gate-outbox-retry");
    await ledger.admitRequest(admission());
    const first = await ledger.claimOutbox({ workerId: "dispatcher-0001", now: NOW, leaseMs: 100 });
    await expect(ledger.failOutbox({
      outboxId: first.outboxId, workerId: "dispatcher-0001", leaseGeneration: first.leaseGeneration,
      now: NOW + 1, retryAt: NOW + 100, errorCode: "GITHUB_503", maxAttempts: 2,
    })).resolves.toMatchObject({ state: "RETRY_WAIT" });
    await expect(ledger.claimOutbox({ workerId: "dispatcher-0002", now: NOW + 99, leaseMs: 100 })).resolves.toBeNull();
    const second = await ledger.claimOutbox({ workerId: "dispatcher-0002", now: NOW + 100, leaseMs: 100 });
    await expect(ledger.failOutbox({
      outboxId: second.outboxId, workerId: "dispatcher-0002", leaseGeneration: second.leaseGeneration,
      now: NOW + 101, retryAt: NOW + 200, errorCode: "GITHUB_503", maxAttempts: 2,
    })).resolves.toMatchObject({ state: "DEAD_LETTER" });
    await expect(ledger.getOutbox({ outboxId: second.outboxId })).resolves.toMatchObject({ state: "DEAD_LETTER", attempts: 2 });
  });
});

describe("SecurityGateLedger UNKNOWN terminal state", () => {
  it("records an UNKNOWN reason only for the exact claimed workflow identity", async () => {
    const ledger = ledgerFor("security-gate-unknown-claim");
    await ledger.admitRequest(admission());
    await ledger.claimRequest(claim());

    await expect(ledger.markClaimUnknown({
      nonce: "nonce-00000000000000000001",
      runId: "run-00000001",
      runAttempt: 1,
      runnerRepositoryId: "987654321",
      workflowSha: SHA40_B,
      now: NOW + 2_000,
      reasonCode: "RUNNER_LOST",
    })).resolves.toMatchObject({ updated: false, reason: "CLAIM_MISMATCH" });

    await expect(ledger.markClaimUnknown({
      nonce: "nonce-00000000000000000001",
      runId: "run-00000001",
      runAttempt: 1,
      runnerRepositoryId: "987654321",
      workflowSha: SHA40_A,
      now: NOW + 3_000,
      reasonCode: "RUNNER_LOST",
    })).resolves.toMatchObject({ updated: true, state: "UNKNOWN", reasonCode: "RUNNER_LOST" });

    await expect(ledger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "UNKNOWN", unknownReasonCode: "RUNNER_LOST", unknownAt: NOW + 3_000 });
    await expect(ledger.claimRequest(claim({ now: NOW + 4_000 }))).resolves.toMatchObject({ status: "UNKNOWN" });
  });
});

describe("SecurityGateLedger bounded retention and admission capacity", () => {
  it("does not dispatch an expired request and dead-letters its pending outbox event", async () => {
    const ledger = ledgerFor("security-gate-expired-outbox");
    const result = await ledger.admitRequest(admission({ expiresAt: NOW + 1_000 }));
    await expect(ledger.claimOutbox({
      workerId: "dispatcher-0001",
      now: NOW + 1_000,
      leaseMs: 100,
    })).resolves.toBeNull();
    await expect(ledger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "STALE" });
    await expect(ledger.getOutbox({ outboxId: result.outboxId }))
      .resolves.toMatchObject({ state: "DEAD_LETTER", lastErrorCode: "REQUEST_EXPIRED" });
  });

  it("retains STALE replay tombstones for 30 days, then prunes them with their outbox row", async () => {
    const ledger = ledgerFor("security-gate-tombstone-retention");
    const first = await ledger.admitRequest(admission({ expiresAt: NOW + 1_000 }));
    await ledger.claimRequest(claim({ now: NOW + 1_000 }));
    const day = 24 * 60 * 60 * 1000;

    const beforeRetention = NOW + 29 * day;
    await ledger.admitRequest(admission({
      deliveryId: "delivery-00000002",
      nonce: "nonce-00000000000000000002",
      correlationId: "correlation-00000002",
      now: beforeRetention,
      expiresAt: beforeRetention + 300_000,
    }));
    await expect(ledger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "STALE" });

    const afterRetention = NOW + 31 * day;
    await ledger.admitRequest(admission({
      deliveryId: "delivery-00000003",
      nonce: "nonce-00000000000000000003",
      correlationId: "correlation-00000003",
      now: afterRetention,
      expiresAt: afterRetention + 300_000,
    }));
    await expect(ledger.getRequest({ nonce: "nonce-00000000000000000001" })).resolves.toBeNull();
    await expect(ledger.getOutbox({ outboxId: first.outboxId })).resolves.toBeNull();
  });

  it("fails closed at the 1000 unresolved-request ceiling", async () => {
    const ledger = ledgerFor("security-gate-active-capacity");
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec(`
        WITH RECURSIVE seq(x) AS (
          SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 1000
        )
        INSERT INTO security_gate_requests (
          request_id, delivery_id, nonce, correlation_id, repository_id,
          pull_request_number, base_sha, head_sha, policy_id, policy_digest,
          signed_envelope, envelope_sha256, state, created_at, expires_at
        )
        SELECT
          'capacity-corr-' || printf('%08d', x),
          'capacity-del-' || printf('%08d', x),
          'nonce-' || printf('%016d', x),
          'capacity-corr-' || printf('%08d', x),
          '123456789', 1, printf('%040x', x), printf('%040x', x + 1000),
          'policy-capacity', printf('%064x', x),
          'mbtg1.key-01.eyJ4IjoxfQ.c2lnbmF0dXJl', printf('%064x', x),
          'ISSUED', ?, ?
        FROM seq
      `, NOW, NOW + 300_000);
    });
    await expect(ledger.admitRequest(admission({
      deliveryId: "delivery-capacity-01",
      nonce: "nonce-capacity-0000000001",
      correlationId: "correlation-capacity-01",
    }))).resolves.toMatchObject({ status: "CAPACITY_EXCEEDED", reason: "ACTIVE_BACKLOG_LIMIT" });
  });

  it("fails closed at the 10000 retained-row ceiling without deleting recent tombstones", async () => {
    const ledger = ledgerFor("security-gate-retained-capacity");
    await runInDurableObject(ledger, async instance => {
      instance.ctx.storage.sql.exec(`
        WITH RECURSIVE seq(x) AS (
          SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 10000
        )
        INSERT INTO security_gate_requests (
          request_id, delivery_id, nonce, correlation_id, repository_id,
          pull_request_number, base_sha, head_sha, policy_id, policy_digest,
          signed_envelope, envelope_sha256, state, created_at, expires_at
        )
        SELECT
          'retained-corr-' || printf('%08d', x),
          'retained-del-' || printf('%08d', x),
          'retained-nonce-' || printf('%016d', x),
          'retained-corr-' || printf('%08d', x),
          '123456789', 1, printf('%040x', x), printf('%040x', x + 1000),
          'policy-retained', printf('%064x', x),
          'mbtg1.key-01.eyJ4IjoxfQ.c2lnbmF0dXJl', printf('%064x', x),
          'STALE', ?, ?
        FROM seq
      `, NOW, NOW + 1);
    });
    await expect(ledger.admitRequest(admission({
      deliveryId: "delivery-retained-01",
      nonce: "nonce-retained-0000000001",
      correlationId: "correlation-retained-01",
    }))).resolves.toMatchObject({ status: "CAPACITY_EXCEEDED", reason: "RETAINED_LEDGER_LIMIT" });
  });
});

  it("never auto-prunes CLAIMED or UNKNOWN records during stale-tombstone cleanup", async () => {
    const day = 24 * 60 * 60 * 1000;
    const afterRetention = NOW + 31 * day;

    const claimedLedger = ledgerFor("security-gate-claimed-retention");
    await claimedLedger.admitRequest(admission());
    await claimedLedger.claimRequest(claim());
    await claimedLedger.admitRequest(admission({
      deliveryId: "delivery-00000002",
      nonce: "nonce-00000000000000000002",
      correlationId: "correlation-00000002",
      now: afterRetention,
      expiresAt: afterRetention + 300_000,
    }));
    await expect(claimedLedger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "CLAIMED" });

    const unknownLedger = ledgerFor("security-gate-unknown-retention");
    await unknownLedger.admitRequest(admission());
    await unknownLedger.claimRequest(claim());
    await unknownLedger.markClaimUnknown({
      nonce: "nonce-00000000000000000001",
      runId: "run-00000001",
      runAttempt: 1,
      runnerRepositoryId: "987654321",
      workflowSha: SHA40_A,
      now: NOW + 2_000,
      reasonCode: "RUNNER_LOST",
    });
    await unknownLedger.admitRequest(admission({
      deliveryId: "delivery-00000002",
      nonce: "nonce-00000000000000000002",
      correlationId: "correlation-00000002",
      now: afterRetention,
      expiresAt: afterRetention + 300_000,
    }));
    await expect(unknownLedger.getRequest({ nonce: "nonce-00000000000000000001" }))
      .resolves.toMatchObject({ state: "UNKNOWN", unknownReasonCode: "RUNNER_LOST" });
  });
