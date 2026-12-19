import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/worker.js";
import { replayRegistryObjectName, TRUSTED_REPLAY_IDENTITY } from "../src/replay-registry.js";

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

async function consume(value, token = AUTH, runtimeEnv = testEnv) {
  return worker.fetch(new Request(BASE + "/internal/replay-registry/consume", {
    method: "POST",
    headers: {
      "content-type": "application/json",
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

  it("rejects invalid run identifiers and non-POST methods", async () => {
    const value = payload();
    expect((await consume({ ...value, run_id: 0 })).status).toBe(400);
    expect((await worker.fetch(new Request(BASE + "/internal/replay-registry/consume"), testEnv)).status).toBe(405);
  });

  it("writes the consumption row and audit event in the same transaction", async () => {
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
      const events = state.storage.sql.exec(
        `SELECT outcome FROM replay_audit_events ${identityWhere} ORDER BY event_id`,
        ...identityArgs
      ).toArray().map(row => row.outcome);
      expect(consumptions).toBe(1);
      expect(events).toEqual(["CONSUMED", "REPLAY", "IDENTITY_CONFLICT"]);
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
