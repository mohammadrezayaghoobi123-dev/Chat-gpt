import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

function registryFor(label) {
  return env.ISSUANCE_REGISTRY.get(
    env.ISSUANCE_REGISTRY.idFromName("platform-admission-registry-test-" + label),
  );
}

function requestRecord(overrides = {}) {
  const id = crypto.randomUUID();
  return {
    idempotencyScope: "1".repeat(64),
    requestDigest: "2".repeat(64),
    grantJti: "grant-jti-" + id,
    schedulerJti: "scheduler-jti-" + id,
    directoryJti: "directory-jti-" + id,
    admissionId: "admission-" + id,
    expiresAt: Math.floor(Date.now() / 1000) + 120,
    token: "ad1.platform-key-test.payload.signature",
    ...overrides,
  };
}

async function consume(registry, input) {
  return registry.fetch(new Request("https://registry.internal/v1/consume", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }));
}

async function recordCount(registry) {
  return runInDurableObject(registry, async instance => {
    return (await instance.ctx.storage.list()).size;
  });
}

describe("Platform Admission durable issuance registry", () => {
  it("atomically persists idempotency, admission identity, and all three replay fences", async () => {
    const registry = registryFor(crypto.randomUUID());
    const input = requestRecord();

    const first = await consume(registry, input);
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({ replayed: false, grant: input.token });

    const retry = await consume(registry, input);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ replayed: true, grant: input.token });

    const beforeConflict = await recordCount(registry);
    const conflict = await consume(registry, {
      ...input,
      requestDigest: "3".repeat(64),
    });
    expect(conflict.status).toBe(409);
    expect(await recordCount(registry)).toBe(beforeConflict);

    const replay = await consume(registry, {
      ...requestRecord({
        idempotencyScope: "4".repeat(64),
        schedulerJti: input.schedulerJti,
      }),
    });
    expect(replay.status).toBe(409);
    expect(await recordCount(registry)).toBe(beforeConflict);
  });

  it("linearizes concurrent duplicate issuance into one durable grant", async () => {
    const registry = registryFor(crypto.randomUUID());
    const input = requestRecord();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => consume(registry, input)),
    );
    const statuses = responses.map(response => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);

    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(new Set(bodies.map(body => body.grant)).size).toBe(1);
    expect(bodies.filter(body => body.replayed === false)).toHaveLength(1);
  });

  it("rejects malformed registry records without partial persistence", async () => {
    const registry = registryFor(crypto.randomUUID());
    const before = await recordCount(registry);
    const response = await consume(registry, { idempotencyScope: "not-a-digest" });
    expect(response.status).toBe(400);
    expect(await recordCount(registry)).toBe(before);
  });
});
