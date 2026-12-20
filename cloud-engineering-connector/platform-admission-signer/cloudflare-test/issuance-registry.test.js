import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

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
    keysetVersions: { signer: 3, scheduler: 7, directory: 5 },
    keysetFingerprints: { signer: "a".repeat(64), scheduler: "b".repeat(64), directory: "c".repeat(64) },
    token: "ad1.platform-key-test.payload.signature",
    ...overrides,
  };
}

async function observeKeysets(registry, versions, fingerprints = {
  signer: "a".repeat(64), scheduler: "b".repeat(64), directory: "c".repeat(64),
}) {
  return registry.fetch(new Request("https://registry.internal/v1/observe-keysets", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "observe-keysets", versions, fingerprints }),
  }));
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
    expect((await observeKeysets(registry, input.keysetVersions, input.keysetFingerprints)).status).toBe(200);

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

  it("rejects an idempotency retry when either authorization proof identity changes", async () => {
    for (const field of ["schedulerJti", "directoryJti"]) {
      const registry = registryFor("idempotency-proof-" + field + "-" + crypto.randomUUID());
      const original = requestRecord();
      expect((await observeKeysets(
        registry, original.keysetVersions, original.keysetFingerprints,
      )).status).toBe(200);
      expect((await consume(registry, original)).status).toBe(201);

      const beforeConflict = await recordCount(registry);
      const changedProofIdentity = await consume(registry, {
        ...original,
        [field]: field + "-different-" + crypto.randomUUID(),
      });
      expect(changedProofIdentity.status, field).toBe(409);
      expect(await changedProofIdentity.json()).toMatchObject({
        error: { code: "IDEMPOTENCY_CONFLICT" },
      });
      expect(await recordCount(registry)).toBe(beforeConflict);
    }
  });

  it("rejects reuse of each proof JTI and admission ID across idempotency scopes", async () => {
    for (const [field, scope] of [
      ["grantJti", "5".repeat(64)],
      ["schedulerJti", "6".repeat(64)],
      ["directoryJti", "7".repeat(64)],
      ["admissionId", "8".repeat(64)],
    ]) {
      const registry = registryFor(field + "-" + crypto.randomUUID());
      const original = requestRecord();
      expect((await observeKeysets(
        registry, original.keysetVersions, original.keysetFingerprints,
      )).status).toBe(200);
      expect((await consume(registry, original)).status).toBe(201);

      const beforeReplay = await recordCount(registry);
      const replay = await consume(registry, requestRecord({
        idempotencyScope: scope,
        [field]: original[field],
      }));
      expect(replay.status, field).toBe(409);
      expect(await recordCount(registry)).toBe(beforeReplay);
    }
  });

  it("linearizes concurrent cross-scope reuse of every proof JTI and admission ID", async () => {
    for (const field of ["grantJti", "schedulerJti", "directoryJti", "admissionId"]) {
      const registry = registryFor("concurrent-replay-" + field + "-" + crypto.randomUUID());
      const original = requestRecord();
      expect((await observeKeysets(
        registry, original.keysetVersions, original.keysetFingerprints,
      )).status).toBe(200);
      const before = await recordCount(registry);
      const contender = requestRecord({
        idempotencyScope: crypto.randomUUID().replace(/-/g, "").padEnd(64, "a").slice(0, 64),
        [field]: original[field],
      });

      const responses = await Promise.all([
        consume(registry, original),
        consume(registry, contender),
      ]);
      expect(responses.map(response => response.status).sort((a, b) => a - b), field)
        .toEqual([201, 409]);
      const rejected = responses.find(response => response.status === 409);
      expect(await rejected.json()).toMatchObject({
        error: { code: "PROOF_REPLAY_OR_ADMISSION_COLLISION" },
      });
      expect(await recordCount(registry)).toBe(before + 7);
    }
  });

  it("linearizes concurrent duplicate issuance into one durable grant", async () => {
    const registry = registryFor(crypto.randomUUID());
    const input = requestRecord();
    expect((await observeKeysets(registry, input.keysetVersions, input.keysetFingerprints)).status).toBe(200);
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => consume(registry, input)),
    );
    const statuses = responses.map(response => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);

    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(new Set(bodies.map(body => body.grant)).size).toBe(1);
    expect(bodies.filter(body => body.replayed === false)).toHaveLength(1);
  });


  it("persists monotonic keyset versions and rejects rollback atomically", async () => {
    const registry = registryFor(crypto.randomUUID());
    const fingerprints = { signer: "a".repeat(64), scheduler: "b".repeat(64), directory: "c".repeat(64) };
    const observe = (versions, nextFingerprints = fingerprints) => registry.fetch(new Request("https://registry.internal/v1/observe-keysets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "observe-keysets", versions, fingerprints: nextFingerprints }),
    }));
    const first = await observe({ signer: 3, scheduler: 7, directory: 5 });
    expect(first.status).toBe(200);
    const sameVersionSubstitution = await observe(
      { signer: 3, scheduler: 7, directory: 5 },
      { ...fingerprints, signer: "d".repeat(64) },
    );
    expect(sameVersionSubstitution.status).toBe(409);
    const rollback = await observe({ signer: 2, scheduler: 7, directory: 5 });
    expect(rollback.status).toBe(409);
    const state = await runInDurableObject(registry, async instance => {
      return {
        signer: await instance.ctx.storage.get("keyset-version:signer"),
        scheduler: await instance.ctx.storage.get("keyset-version:scheduler"),
        directory: await instance.ctx.storage.get("keyset-version:directory"),
        signerFingerprint: await instance.ctx.storage.get("keyset-fingerprint:signer"),
      };
    });
    expect(state).toEqual({ signer: 3, scheduler: 7, directory: 5, signerFingerprint: fingerprints.signer });
  });

  it("does not return an expired grant on an idempotent retry", async () => {
    const registry = registryFor(crypto.randomUUID());
    const input = requestRecord({ expiresAt: Math.floor(Date.now() / 1000) + 120 });
    expect((await observeKeysets(registry, input.keysetVersions, input.keysetFingerprints)).status).toBe(200);
    expect((await consume(registry, input)).status).toBe(201);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date((input.expiresAt + 1) * 1000));
      const retry = await consume(registry, input);
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({
        error: { code: "IDEMPOTENCY_GRANT_EXPIRED" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires replay and idempotency indexes only after the grant expiry retention window", async () => {
    const registry = registryFor(crypto.randomUUID());
    const input = requestRecord();
    expect((await observeKeysets(registry, input.keysetVersions, input.keysetFingerprints)).status).toBe(200);
    const response = await consume(registry, input);
    expect(response.status).toBe(201);
    const alarm = await runInDurableObject(registry, async instance => instance.ctx.storage.getAlarm());
    expect(alarm).toBeTypeOf("number");

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(Date.now() + 12 * 60 * 1000));
      await runInDurableObject(registry, async instance => instance.alarm());
      expect(await recordCount(registry)).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });


  it("rejects a stale keyset snapshot atomically at the admission-consume boundary", async () => {
    const registry = registryFor(crypto.randomUUID());
    const currentVersions = { signer: 4, scheduler: 8, directory: 6 };
    const currentFingerprints = { signer: "d".repeat(64), scheduler: "e".repeat(64), directory: "f".repeat(64) };
    expect((await observeKeysets(registry, currentVersions, currentFingerprints)).status).toBe(200);
    const stale = requestRecord({
      keysetVersions: { signer: 3, scheduler: 7, directory: 5 },
      keysetFingerprints: { signer: "a".repeat(64), scheduler: "b".repeat(64), directory: "c".repeat(64) },
    });
    const before = await recordCount(registry);
    const response = await consume(registry, stale);
    expect(response.status).toBe(409);
    expect(await recordCount(registry)).toBe(before);
  });

  it("rejects malformed registry records without partial persistence", async () => {
    const registry = registryFor(crypto.randomUUID());
    const before = await recordCount(registry);
    const response = await consume(registry, { idempotencyScope: "not-a-digest" });
    expect(response.status).toBe(400);
    expect(await recordCount(registry)).toBe(before);
  });
});
