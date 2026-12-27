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

  it("rejects committing an attestation after its reserved issuance window expires", async () => {
    const stub = getStub("op-" + "5".repeat(64));
    const scopedOperationId = "op-" + "5".repeat(64);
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
  });

  it("converges concurrent commits of the same assertion to one durable receipt", async () => {
    const stub = getStub("op-" + "4".repeat(64));
    const scopedOperationId = "op-" + "4".repeat(64);
    const nowMs = Date.now();
    const reserved = await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const assertion = assertionFor(reserved.jti);
    const assertionDigest = await sha256Canonical({ assertion });
    const input = {
      operationId: scopedOperationId,
      evidenceDigest,
      generation: reserved.generation,
      jti: reserved.jti,
      issuedAt: reserved.issuedAt,
      expiresAt: reserved.expiresAt,
      assertion,
      assertionDigest,
      nowMs: nowMs + 1,
    };
    const [left, right] = await Promise.all([
      stub.commitIssuance(input),
      stub.commitIssuance(input),
    ]);
    expect(left).toMatchObject({
      found: true,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
    expect(right).toMatchObject({
      found: true,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
    expect([left.existing, right.existing].sort()).toEqual([false, true]);
    expect(await stub.getIssuance({ operationId: scopedOperationId })).toMatchObject({
      found: true,
      assertion,
      assertionDigest,
      generation: reserved.generation,
      jti: reserved.jti,
    });
  });

  it("rejects reservation when the clock moves behind the durable issuance timestamp", async () => {
    const stub = getStub("op-" + "3".repeat(64));
    const scopedOperationId = "op-" + "3".repeat(64);
    const nowMs = Date.now();
    await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs,
      ttlSeconds: 900,
    });
    const rejectionCode = await runInDurableObject(stub, instance => {
      try {
        instance.reserveIssuance({
          operationId: scopedOperationId,
          evidenceDigest,
          nowMs: nowMs - 1,
          ttlSeconds: 900,
        });
      } catch (error) {
        return error?.code ?? null;
      }
      return null;
    });
    expect(rejectionCode).toBe("REGISTRY_TERMINAL_ATTESTOR_CLOCK_ROLLBACK");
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

  it("detects a dropped safety trigger even when an attacker recreates its name with a no-op body", async () => {
    const stub = getStub("op-" + "2".repeat(64));
    const scopedOperationId = "op-" + "2".repeat(64);
    await stub.reserveIssuance({
      operationId: scopedOperationId,
      evidenceDigest,
      nowMs: Date.now(),
      ttlSeconds: 900,
    });
    const integrity = await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER registry_terminal_attestor_issuance_no_delete");
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER registry_terminal_attestor_issuance_no_delete " +
        "BEFORE DELETE ON registry_terminal_attestor_issuance BEGIN SELECT 1; END",
      );
      const integrity = instance.inspectIntegritySync();
      let rejectionCode = null;
      try {
        instance.reserveIssuance({
          operationId: "op-" + "3".repeat(64),
          evidenceDigest,
          nowMs: Date.now() + 1,
          ttlSeconds: 900,
        });
      } catch (error) {
        rejectionCode = error?.code ?? null;
      }
      return { integrity, rejectionCode };
    });
    expect(integrity.integrity.ready).toBe(false);
    expect(integrity.integrity.invalidTriggers).toContain("registry_terminal_attestor_issuance_no_delete");
    expect(integrity.rejectionCode).toBe("REGISTRY_TERMINAL_ATTESTOR_SCHEMA_CORRUPT");
  });

});
