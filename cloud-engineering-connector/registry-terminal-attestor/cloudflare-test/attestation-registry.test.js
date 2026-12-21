import { sha256Canonical } from "../../orchestrator-protocol.js";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const operationId = "op-" + "a".repeat(64);
const evidenceDigest = "b".repeat(64);

function getStub(name = operationId) {
  return env.REGISTRY_TERMINAL_ATTESTATIONS.get(
    env.REGISTRY_TERMINAL_ATTESTATIONS.idFromName(name),
  );
}

function assertionFor(jti) {
  return "rta1.terminalA." + jti + "." + "c".repeat(86);
}

describe("RegistryTerminalAttestationRegistry", () => {
  it("reserves, commits, and replays one immutable assertion for identical evidence", async () => {
    const stub = getStub();
    const nowMs = Date.now();
    const reserved = await stub.reserveIssuance({
      operationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    expect(reserved).toMatchObject({
      found: true,
      existing: false,
      generation: 1,
      issuedAt: nowMs,
      expiresAt: nowMs + 900_000,
    });

    const assertion = assertionFor(reserved.jti);
    const assertionDigest = await sha256Canonical({ assertion });
    const committed = await stub.commitIssuance({
      operationId,
      evidenceDigest,
      generation: reserved.generation,
      jti: reserved.jti,
      issuedAt: reserved.issuedAt,
      expiresAt: reserved.expiresAt,
      assertion,
      assertionDigest,
      nowMs: nowMs + 1,
    });
    expect(committed).toMatchObject({
      found: true,
      existing: false,
      assertion,
      assertionDigest,
      generation: 1,
    });

    const replay = await stub.reserveIssuance({
      operationId,
      evidenceDigest,
      nowMs: nowMs + 2,
      ttlSeconds: 900,
    });
    expect(replay).toMatchObject({
      found: true,
      existing: true,
      assertion,
      assertionDigest,
      jti: reserved.jti,
      generation: 1,
    });
    expect(await stub.getIssuance({ operationId })).toMatchObject({
      found: true,
      evidenceDigest,
      assertion,
      assertionDigest,
      generation: 1,
    });
  });

  it("replays an already committed issuance after expiry without changing its evidence", async () => {
    const scopedOperationId = "op-" + "d".repeat(64);
    const stub = getStub(scopedOperationId);
    const nowMs = Date.now();
    const reserved = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const assertion = assertionFor(reserved.jti);
    const assertionDigest = await sha256Canonical({ assertion });
    await stub.commitIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      generation: reserved.generation,
      jti: reserved.jti,
      issuedAt: reserved.issuedAt,
      expiresAt: reserved.expiresAt,
      assertion,
      assertionDigest,
      nowMs: nowMs + 1,
    });

    const replay = await stub.commitIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      generation: reserved.generation,
      jti: reserved.jti,
      issuedAt: reserved.issuedAt,
      expiresAt: reserved.expiresAt,
      assertion,
      assertionDigest,
      nowMs: reserved.expiresAt + 1,
    });
    expect(replay).toMatchObject({
      found: true,
      existing: true,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
    expect(await stub.getIssuance({ operationId: scopedOperationId })).toMatchObject({
      found: true,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
  });

  it("rejects a different evidence digest for an already reserved operation", async () => {
    const stub = getStub("op-" + "e".repeat(64));
    const scopedOperationId = "op-" + "e".repeat(64);
    await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs: Date.now(),
      ttlSeconds: 900,
    });
    const rejectionCode = await runInDurableObject(stub, instance => {
      try {
        instance.reserveIssuance({
          operationId: scopedOperationId,
          evidenceDigest: "f".repeat(64),
          nowMs: Date.now() + 1,
          ttlSeconds: 900,
        });
      } catch (error) {
        return error?.code ?? null;
      }
      return null;
    });
    expect(rejectionCode).toBe("REGISTRY_TERMINAL_ATTESTOR_EVIDENCE_CONFLICT");
  });

  it("rotates an expired pending issuance without deleting the prior event history", async () => {
    const stub = getStub("op-" + "9".repeat(64));
    const scopedOperationId = "op-" + "9".repeat(64);
    const nowMs = Date.now();
    const first = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const second = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs: first.expiresAt + 1,
      ttlSeconds: 900,
    });
    expect(second).toMatchObject({
      found: true,
      existing: false,
      generation: 2,
      assertion: null,
    });
    expect(second.jti).not.toBe(first.jti);
    const state = await runInDurableObject(stub, instance => ({
      issuance: instance.ctx.storage.sql.exec(
        "SELECT generation, jti FROM registry_terminal_attestor_issuance WHERE operation_id=?",
        scopedOperationId,
      ).one(),
      events: instance.ctx.storage.sql.exec(
        "SELECT generation, event_type FROM registry_terminal_attestor_events WHERE operation_id=? ORDER BY generation, event_type",
        scopedOperationId,
      ).toArray(),
    }));
    expect(Number(state.issuance.generation)).toBe(2);
    expect(state.events).toHaveLength(2);
    expect(state.events.map(event => event.event_type)).toEqual(["RESERVED", "RESERVED"]);
  });

  it("serializes concurrent duplicate reservations to the same generation and JTI", async () => {
    const stub = getStub("op-" + "8".repeat(64));
    const scopedOperationId = "op-" + "8".repeat(64);
    const nowMs = Date.now();
    const [left, right] = await Promise.all([
      stub.reserveIssuance({ operationId: scopedOperationId, evidenceDigest, nowMs, ttlSeconds: 900 }),
      stub.reserveIssuance({ operationId: scopedOperationId, evidenceDigest, nowMs, ttlSeconds: 900 }),
    ]);
    expect(left.generation).toBe(right.generation);
    expect(left.jti).toBe(right.jti);
  });

  it("rejects an assertion digest that does not match the stored signed assertion", async () => {
    const stub = getStub("op-" + "6".repeat(64));
    const scopedOperationId = "op-" + "6".repeat(64);
    const nowMs = Date.now();
    const reserved = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const assertion = assertionFor(reserved.jti);
    const rejectionCode = await runInDurableObject(stub, async instance => {
      try {
        await instance.commitIssuance({
          operationId: scopedOperationId,
          evidenceDigest,
          generation: reserved.generation,
          jti: reserved.jti,
          issuedAt: reserved.issuedAt,
          expiresAt: reserved.expiresAt,
          assertion,
          assertionDigest: "e".repeat(64),
          nowMs: nowMs + 1,
        });
      } catch (error) {
        return error?.code ?? null;
      }
      return null;
    });
    expect(rejectionCode).toBe("REGISTRY_TERMINAL_ATTESTOR_ASSERTION_DIGEST_MISMATCH");
    expect(await stub.getIssuance({ operationId: scopedOperationId })).toMatchObject({
      found: true,
      assertion: null,
      assertionDigest: null,
    });
  });


  it("accepts committing an issuance immediately before its expiry", async () => {
    const scopedOperationId = "op-" + "4".repeat(64);
    const stub = getStub(scopedOperationId);
    const nowMs = Date.now();
    const reserved = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const assertion = assertionFor(reserved.jti);
    const assertionDigest = await sha256Canonical({ assertion });
    const committed = await stub.commitIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      generation: reserved.generation,
      jti: reserved.jti,
      issuedAt: reserved.issuedAt,
      expiresAt: reserved.expiresAt,
      assertion,
      assertionDigest,
      nowMs: reserved.expiresAt - 1,
    });
    expect(committed).toMatchObject({
      found: true,
      existing: false,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
    expect(await stub.getIssuance({ operationId: scopedOperationId })).toMatchObject({
      found: true,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
  });

  it("rejects committing an issuance at or after its expiry", async () => {
    const scopedOperationId = "op-" + "5".repeat(64);
    const stub = getStub(scopedOperationId);
    const nowMs = Date.now();
    const reserved = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const assertion = assertionFor(reserved.jti);
    const assertionDigest = await sha256Canonical({ assertion });
    const rejectionCode = await runInDurableObject(stub, async instance => {
      try {
        await instance.commitIssuance({
          operationId: scopedOperationId,
          evidenceDigest,
          generation: reserved.generation,
          jti: reserved.jti,
          issuedAt: reserved.issuedAt,
          expiresAt: reserved.expiresAt,
          assertion,
          assertionDigest,
          nowMs: reserved.expiresAt,
        });
      } catch (error) {
        return error?.code ?? null;
      }
      return null;
    });
    expect(rejectionCode).toBe("REGISTRY_TERMINAL_ATTESTOR_ISSUANCE_EXPIRED");
    expect(await stub.getIssuance({ operationId: scopedOperationId })).toMatchObject({
      found: true,
      assertion: null,
      assertionDigest: null,
    });
    const events = await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "SELECT event_type FROM registry_terminal_attestor_events WHERE operation_id=? ORDER BY event_type",
      scopedOperationId,
    ).toArray());
    expect(events.map(event => event.event_type)).toEqual(["RESERVED"]);
  });

  it("rejects deletion and replacement of append-only issuance evidence", async () => {
    const stub = getStub("op-" + "7".repeat(64));
    const scopedOperationId = "op-" + "7".repeat(64);
    const nowMs = Date.now();
    await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    await expect(runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "DELETE FROM registry_terminal_attestor_events WHERE operation_id=?",
        scopedOperationId,
      );
    })).rejects.toThrow();
    await expect(runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "DELETE FROM registry_terminal_attestor_issuance WHERE operation_id=?",
        scopedOperationId,
      );
    })).rejects.toThrow();
  });
});

// CI verification marker: exact PR-770 source snapshot validation 2026-12-21.
