import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/worker.js";
import stagingWorker from "../src/replay-registry-staging.js";
import { ReplayRegistry, replayRegistryObjectName, TRUSTED_REPLAY_IDENTITY } from "../src/replay-registry.js";

const BASE = "https://agent-replay.test";
const AUTH = "test-only-replay-registry-token-0123456789abcdef0123456789";
const testEnv = {
  REPLAY_REGISTRY_AUTH_TOKEN: AUTH,
  REPLAY_REGISTRY: env.REPLAY_REGISTRY
};

function payload(overrides = {}) {
  return {
    ...TRUSTED_REPLAY_IDENTITY,
    run_id: Date.now() + Math.floor(Math.random() * 1_000_000),
    run_attempt: 1,
    record_sha256: "a".repeat(64),
    ...overrides
  };
}

async function consume(value, token = AUTH, runtimeEnv = testEnv, contentType = "application/json", rawBody = JSON.stringify(value)) {
  return worker.fetch(new Request(BASE + "/internal/replay-registry/consume", {
    method: "POST",
    headers: {
      ...(contentType === null ? {} : { "content-type": contentType }),
      ...(token === null ? {} : { authorization: "Bearer " + token })
    },
    body: rawBody
  }), runtimeEnv);
}

async function receipt(value, token = AUTH, runtimeEnv = testEnv, contentType = "application/json") {
  return worker.fetch(new Request(BASE + "/internal/replay-registry/receipt", {
    method: "POST",
    headers: {
      ...(contentType === null ? {} : { "content-type": contentType }),
      ...(token === null ? {} : { authorization: "Bearer " + token })
    },
    body: JSON.stringify(value)
  }), runtimeEnv);
}

async function registryStub(value) {
  const name = await replayRegistryObjectName(value);
  return env.REPLAY_REGISTRY.get(env.REPLAY_REGISTRY.idFromName(name));
}

describe("Cloudflare Workers runtime: atomic Replay Registry", () => {
  it("atomically consumes a trusted workflow identity once", async () => {
    const value = payload();
    const response = await consume(value);
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.status).toBe("CONSUMED");
    expect(result.consumed_at).toEqual(expect.any(String));
    expect(result.event_at).toEqual(expect.any(String));
  });

  it("rejects an exact retry as REPLAY rather than treating it as success", async () => {
    const value = payload();
    expect((await consume(value)).status).toBe(201);
    const replay = await consume(value);
    expect(replay.status).toBe(409);
    expect((await replay.json()).status).toBe("REPLAY");
  });

  it("recovers the original receipt after a committed consume response is lost", async () => {
    const value = payload();
    const objectName = await replayRegistryObjectName(value);
    const objectId = env.REPLAY_REGISTRY.idFromName(objectName);
    const durableObjectStub = env.REPLAY_REGISTRY.get(objectId);
    let loseResponse = true;
    const ambiguousEnv = {
      ...testEnv,
      REPLAY_REGISTRY: {
        idFromName: () => objectId,
        get: () => ({
          fetch: async request => {
            const response = await durableObjectStub.fetch(request);
            if (loseResponse) {
              loseResponse = false;
              throw new Error("Injected response loss after Durable Object commit.");
            }
            return response;
          }
        })
      }
    };

    const uncertain = await consume(value, AUTH, ambiguousEnv);
    expect(uncertain.status).toBe(503);

    const retry = await consume(value);
    expect(retry.status).toBe(409);
    expect((await retry.json()).status).toBe("REPLAY");

    const recovered = await receipt(value);
    expect(recovered.status).toBe(200);
    const recoveredResult = await recovered.json();
    expect(recoveredResult.status).toBe("CONSUMED");
    expect(recoveredResult.consumed_at).toEqual(expect.any(String));

    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const identityArgs = [
        value.issuer,
        value.workflow_identity,
        value.repository_id,
        value.run_id,
        value.run_attempt
      ];
      const consumptionCount = state.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM replay_consumptions
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        ...identityArgs
      ).one().count;
      const summary = state.storage.sql.exec(
        `SELECT replay_count FROM replay_audit_summary
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        ...identityArgs
      ).one();
      expect(consumptionCount).toBe(1);
      expect(summary.replay_count).toBe(1);
    });
  });

  it("recovers an exact authenticated receipt without mutating replay audit counters", async () => {
    const value = payload();
    const first = await consume(value);
    expect(first.status).toBe(201);
    const firstResult = await first.json();

    const found = await receipt(value);
    expect(found.status).toBe(200);
    const foundResult = await found.json();
    expect(foundResult.status).toBe("CONSUMED");
    expect(foundResult.consumed_at).toBe(firstResult.consumed_at);

    expect((await receipt({ ...value, record_sha256: "b".repeat(64) })).status).toBe(404);
    expect((await receipt({ ...value, run_id: value.run_id + 1 })).status).toBe(404);
    expect((await receipt(value, null)).status).toBe(401);
    expect((await receipt(value, "wrong-token")).status).toBe(401);
    expect((await receipt(value, AUTH, testEnv, "text/plain")).status).toBe(415);

    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const summary = state.storage.sql.exec(
        `SELECT replay_count, conflict_count FROM replay_audit_summary
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      ).one();
      expect(summary.replay_count).toBe(0);
      expect(summary.conflict_count).toBe(0);
    });
  });

  it("rejects a changed digest for the same identity as IDENTITY_CONFLICT", async () => {
    const value = payload();
    expect((await consume(value)).status).toBe(201);
    const conflict = await consume({ ...value, record_sha256: "b".repeat(64) });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).status).toBe("IDENTITY_CONFLICT");
  });

  it("treats a new run attempt as a distinct identity", async () => {
    const value = payload();
    expect((await consume(value)).status).toBe(201);
    const nextAttempt = { ...value, run_attempt: 2 };
    const response = await consume(nextAttempt);
    expect(response.status).toBe(201);
    expect((await response.json()).status).toBe("CONSUMED");
  });

  it("serializes concurrent consumers with exactly one winner", async () => {
    const value = payload();
    const responses = await Promise.all(
      Array.from({ length: 16 }, () => consume(value))
    );
    expect(responses.filter(response => response.status === 201)).toHaveLength(1);
    expect(responses.filter(response => response.status === 409)).toHaveLength(15);
    const outcomes = await Promise.all(responses.map(response => response.json()));
    expect(outcomes.filter(item => item.status === "CONSUMED")).toHaveLength(1);
    expect(outcomes.filter(item => item.status === "REPLAY")).toHaveLength(15);
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const summary = state.storage.sql.exec(
        `SELECT replay_count FROM replay_audit_summary
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      ).one();
      expect(summary.replay_count).toBe(15);
    });
  });

  it("fails closed for missing or incorrect registry credentials", async () => {
    const value = payload();
    expect((await consume(value, null)).status).toBe(401);
    expect((await consume(value, "wrong-token")).status).toBe(401);
    expect((await consume(value, AUTH, { REPLAY_REGISTRY: env.REPLAY_REGISTRY })).status).toBe(503);
  });

  it("rejects forged issuer, workflow, repository and malformed digest", async () => {
    const value = payload();
    expect((await consume({ ...value, issuer: "https://attacker.invalid" })).status).toBe(400);
    expect((await consume({ ...value, workflow_identity: "https://github.com/attacker/repo/workflow.yml@refs/heads/main" })).status).toBe(400);
    expect((await consume({ ...value, repository_id: 1 })).status).toBe(400);
    expect((await consume({ ...value, record_sha256: "A".repeat(64) })).status).toBe(400);
    expect((await consume({ ...value, unexpected: true })).status).toBe(400);
  });

  it("rejects missing or non-JSON media types without consuming the identity", async () => {
    const value = payload();
    const missingType = await consume(value, AUTH, testEnv, null);
    expect(missingType.status).toBe(415);

    const textType = await consume(value, AUTH, testEnv, "text/plain");
    expect(textType.status).toBe(415);

    const malformedBody = await consume(value, AUTH, testEnv, "text/plain", "{");
    expect(malformedBody.status).toBe(415);

    const structuredSuffix = await consume(value, AUTH, testEnv, "application/problem+json");
    expect(structuredSuffix.status).toBe(415);

    const withCharset = await consume(value, AUTH, testEnv, "application/json; charset=utf-8");
    expect(withCharset.status).toBe(201);
    expect((await withCharset.json()).status).toBe("CONSUMED");
  });

  it("keeps the receipt endpoint private and rejects unsupported methods", async () => {
    const value = payload();
    expect((await receipt(value, null)).status).toBe(401);
    const getResponse = await worker.fetch(new Request(BASE + "/internal/replay-registry/receipt"), testEnv);
    expect(getResponse.status).toBe(405);
  });

  it("rejects invalid run identifiers and non-POST methods", async () => {
    const value = payload();
    expect((await consume({ ...value, run_id: 0 })).status).toBe(400);
    expect((await worker.fetch(new Request(BASE + "/internal/replay-registry/consume"), testEnv)).status).toBe(405);
  });

  it("writes one atomic audit summary alongside the consumption row", async () => {
    const value = payload();
    await consume(value);
    await consume(value);
    await consume({ ...value, record_sha256: "c".repeat(64) });
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const identityArgs = [
        value.issuer,
        value.workflow_identity,
        value.repository_id,
        value.run_id,
        value.run_attempt
      ];
      const identityWhere = "WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?";
      const consumptions = state.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM replay_consumptions ${identityWhere}`,
        ...identityArgs
      ).one().count;
      const summaries = state.storage.sql.exec(
        `SELECT * FROM replay_audit_summary ${identityWhere}`,
        ...identityArgs
      ).toArray();
      expect(consumptions).toBe(1);
      expect(summaries).toHaveLength(1);
      expect(summaries[0].replay_count).toBe(1);
      expect(summaries[0].conflict_count).toBe(1);
      expect(summaries[0].last_outcome).toBe("IDENTITY_CONFLICT");
      expect(summaries[0].consumed_at).toEqual(expect.any(String));
      expect(summaries[0].last_event_at).toEqual(expect.any(String));
    });
  });

  it("compacts 1000 replay and 1000 conflict attempts into one summary row", async () => {
    const value = payload();
    expect((await consume(value)).status).toBe(201);
    for (let index = 0; index < 1000; index += 1) {
      expect((await consume(value)).status).toBe(409);
    }
    const conflicting = { ...value, record_sha256: "d".repeat(64) };
    for (let index = 0; index < 1000; index += 1) {
      expect((await consume(conflicting)).status).toBe(409);
    }
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const identityArgs = [
        value.issuer,
        value.workflow_identity,
        value.repository_id,
        value.run_id,
        value.run_attempt
      ];
      const identityWhere = "WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?";
      const summaries = state.storage.sql.exec(
        `SELECT * FROM replay_audit_summary ${identityWhere}`,
        ...identityArgs
      ).toArray();
      expect(summaries).toHaveLength(1);
      expect(summaries[0].replay_count).toBe(1000);
      expect(summaries[0].conflict_count).toBe(1000);
      expect(summaries[0].replay_first_at).toEqual(expect.any(String));
      expect(summaries[0].replay_last_at).toEqual(expect.any(String));
      expect(summaries[0].conflict_first_at).toEqual(expect.any(String));
      expect(summaries[0].conflict_last_at).toEqual(expect.any(String));
    });
  });

  it("migrates legacy audit events atomically and preserves their aggregate", async () => {
    const value = payload();
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE IF EXISTS replay_audit_summary");
      sql.exec("DROP TABLE IF EXISTS replay_audit_events");
      sql.exec("DELETE FROM replay_consumptions");
      sql.exec(`
        CREATE TABLE replay_audit_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          issuer TEXT NOT NULL,
          workflow_identity TEXT NOT NULL,
          repository_id INTEGER NOT NULL,
          run_id INTEGER NOT NULL,
          run_attempt INTEGER NOT NULL,
          record_sha256 TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('CONSUMED', 'REPLAY', 'IDENTITY_CONFLICT')),
          occurred_at TEXT NOT NULL
        )
      `);
      const identityArgs = [
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      ];
      const consumedAt = "2026-12-19T10:00:00.000Z";
      sql.exec(
        `INSERT INTO replay_consumptions
         (issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ...identityArgs, value.record_sha256, consumedAt
      );
      for (const [digest, outcome, occurredAt] of [
        [value.record_sha256, "CONSUMED", consumedAt],
        [value.record_sha256, "REPLAY", "2026-12-19T10:03:00.000Z"],
        [value.record_sha256, "REPLAY", "2026-12-19T10:01:00.000Z"],
        ["e".repeat(64), "IDENTITY_CONFLICT", "2026-12-19T10:04:00.000Z"],
        ["f".repeat(64), "IDENTITY_CONFLICT", "2026-12-19T10:02:00.000Z"]
      ]) {
        sql.exec(
          `INSERT INTO replay_audit_events
           (issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256, outcome, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ...identityArgs, digest, outcome, occurredAt
        );
      }
      new ReplayRegistry(state, testEnv);
      const summary = sql.exec(
        `SELECT * FROM replay_audit_summary
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        ...identityArgs
      ).one();
      expect(summary.consumed_at).toBe(consumedAt);
      expect(summary.replay_count).toBe(2);
      expect(summary.replay_first_at).toBe("2026-12-19T10:03:00.000Z");
      expect(summary.replay_last_at).toBe("2026-12-19T10:01:00.000Z");
      expect(summary.conflict_count).toBe(2);
      expect(summary.conflict_first_at).toBe("2026-12-19T10:04:00.000Z");
      expect(summary.conflict_last_at).toBe("2026-12-19T10:02:00.000Z");
      expect(summary.last_outcome).toBe("IDENTITY_CONFLICT");
      expect(summary.last_event_at).toBe("2026-12-19T10:02:00.000Z");
      expect(sql.exec("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'replay_audit_events'").one().count).toBe(0);
    });
  });

  it("fails closed and preserves legacy data when migration finds an orphan audit event", async () => {
    const value = payload();
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE IF EXISTS replay_audit_summary");
      sql.exec("DROP TABLE IF EXISTS replay_audit_events");
      sql.exec(`
        CREATE TABLE replay_audit_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          issuer TEXT NOT NULL,
          workflow_identity TEXT NOT NULL,
          repository_id INTEGER NOT NULL,
          run_id INTEGER NOT NULL,
          run_attempt INTEGER NOT NULL,
          record_sha256 TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('CONSUMED', 'REPLAY', 'IDENTITY_CONFLICT')),
          occurred_at TEXT NOT NULL
        )
      `);
      const identityArgs = [
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      ];
      sql.exec(
        `INSERT INTO replay_audit_events
         (issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256, outcome, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, 'CONSUMED', ?)`,
        ...identityArgs, value.record_sha256, "2026-12-19T10:00:00.000Z"
      );
      expect(() => new ReplayRegistry(state, testEnv)).toThrow();
      expect(sql.exec("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'replay_audit_events'").one().count).toBe(1);
      expect(sql.exec("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'replay_audit_summary'").one().count).toBe(0);
      sql.exec("DROP TABLE replay_audit_events");
    });
  });

  it("fails closed when consumption data exists but its summary is missing", async () => {
    const value = payload();
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE IF EXISTS replay_audit_summary");
      sql.exec("DROP TABLE IF EXISTS replay_audit_events");
      sql.exec(
        `INSERT INTO replay_consumptions
         (issuer, workflow_identity, repository_id, run_id, run_attempt, record_sha256, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt,
        value.record_sha256, "2026-12-19T10:00:00.000Z"
      );
      expect(() => new ReplayRegistry(state, testEnv)).toThrow();
      expect(sql.exec(
        `SELECT COUNT(*) AS count FROM replay_consumptions
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      ).one().count).toBe(1);
      expect(sql.exec("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'replay_audit_summary'").one().count).toBe(0);
      sql.exec(
        `DELETE FROM replay_consumptions
         WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?`,
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      );
    });
  });

  it("rolls back first consumption when the audit summary write fails", async () => {
    const value = payload();
    const stub = await registryStub(value);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TRIGGER reject_replay_audit_summary
        BEFORE INSERT ON replay_audit_summary
        BEGIN
          SELECT RAISE(ABORT, 'injected summary write failure');
        END
      `);
    });
    const response = await consume(value);
    expect(response.status).toBe(503);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER reject_replay_audit_summary");
      const identityArgs = [
        value.issuer, value.workflow_identity, value.repository_id, value.run_id, value.run_attempt
      ];
      const identityWhere = "WHERE issuer = ? AND workflow_identity = ? AND repository_id = ? AND run_id = ? AND run_attempt = ?";
      expect(state.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM replay_consumptions ${identityWhere}`,
        ...identityArgs
      ).one().count).toBe(0);
      expect(state.storage.sql.exec(
        `SELECT COUNT(*) AS count FROM replay_audit_summary ${identityWhere}`,
        ...identityArgs
      ).one().count).toBe(0);
    });
  });

  it("uses a stable, versioned set of 32 identity-derived shards", async () => {
    const value = payload();
    const first = await replayRegistryObjectName(value);
    const second = await replayRegistryObjectName(value);
    expect(first).toBe(second);
    expect(first).toMatch(/^replay-registry-v1-shard-(0[0-9]|[12][0-9]|3[01])$/);
  });

  it("keeps registry storage inaccessible when the binding is absent", async () => {
    const response = await consume(payload(), AUTH, { REPLAY_REGISTRY_AUTH_TOKEN: AUTH });
    expect(response.status).toBe(503);
  });
});

describe("Cloudflare Workers runtime: isolated Replay Registry staging entrypoint", () => {
  async function stagingRequest(path, method = "POST", token = AUTH, body = payload(), runtimeEnv = testEnv) {
    return stagingWorker.fetch(new Request(BASE + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: "Bearer " + token })
      },
      body: method === "GET" ? undefined : JSON.stringify(body)
    }), runtimeEnv);
  }

  it("does not expose routes other than the exact consume and receipt endpoints", async () => {
    expect((await stagingRequest("/other")).status).toBe(404);
    expect((await stagingRequest("/internal/replay-registry/consume/", "POST")).status).toBe(404);
    expect((await stagingRequest("/internal/replay-registry/receipt/", "POST")).status).toBe(404);
  });

  it("requires POST and fails closed when the staging credential is unavailable", async () => {
    const methodResponse = await stagingRequest("/internal/replay-registry/consume", "GET");
    expect(methodResponse.status).toBe(405);
    expect(methodResponse.headers.get("allow")).toBe("POST");
    const unavailable = await stagingRequest(
      "/internal/replay-registry/consume",
      "POST",
      AUTH,
      payload(),
      { REPLAY_REGISTRY: env.REPLAY_REGISTRY }
    );
    expect(unavailable.status).toBe(503);
  });

  it("rejects incorrect credentials and consumes a valid identity exactly once", async () => {
    const value = payload();
    expect((await stagingRequest("/internal/replay-registry/consume", "POST", "wrong-token", value)).status).toBe(401);
    const first = await stagingRequest("/internal/replay-registry/consume", "POST", AUTH, value);
    expect(first.status).toBe(201);
    expect((await first.json()).status).toBe("CONSUMED");
    const replay = await stagingRequest("/internal/replay-registry/consume", "POST", AUTH, value);
    expect(replay.status).toBe(409);
    expect((await replay.json()).status).toBe("REPLAY");
    const recovered = await stagingRequest("/internal/replay-registry/receipt", "POST", AUTH, value);
    expect(recovered.status).toBe(200);
    expect((await recovered.json()).status).toBe("CONSUMED");
    expect((await stagingRequest("/internal/replay-registry/receipt", "POST", AUTH, {
      ...value, record_sha256: "f".repeat(64)
    })).status).toBe(404);
  });
});
