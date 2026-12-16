import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectorySignerAssertion } from "../identity/tenant-directory-signer-assertion.js";

const tenantId = "tenant-emergency-replacement";
const adminKeys = JSON.stringify({ admin: "a".repeat(64) });
const signerKeys = JSON.stringify({ signer: "b".repeat(64) });

function target(operationId, expectedActiveKeyId, newKeyId) {
  return { operationId, expectedActiveKeyId, newKeyId, reasonCode: "emergency_compromise" };
}

async function assertion(nowMs, operationTarget) {
  return createTenantDirectoryAdminAssertion(adminKeys, "admin", {
    subject: "tenant-directory-provisioner",
    operation: "emergencyReplaceExecutionSigningKey",
    tenantId,
    projectId: null,
    nowMs,
    target: operationTarget,
  });
}

function encoded(length) {
  return btoa(String.fromCharCode(...new Uint8Array(length).fill(7)));
}

describe("Tenant Directory emergency signing-key replacement", () => {
  it("revokes the compromised key atomically and recovers the same operation after signer outage", async () => {
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = adminKeys;
      instance.env.TENANT_DIRECTORY_SIGNER_AUTH_KEYS = signerKeys;
      instance.env.TENANT_DIRECTORY_SIGNER_AUTH_ACTIVE_KID = "signer";
      instance.env.TENANT_DIRECTORY_SIGNER_AUTH_KEY_POLICY = JSON.stringify({ activeKeyId: "signer", verifyOnlyUntil: {} });
      instance.env.ADMISSION_SIGNER = { async fetch() { throw new Error("simulated signer outage"); } };
      instance.ctx.storage.sql.exec(
        "INSERT INTO tenant_directory_execution_signing_keys(key_id, tenant_id, status, public_key, envelope_json, created_at, updated_at) " +
        "VALUES(?, ?, 'active', ?, ?, ?, ?)",
        "compromised-key", tenantId, encoded(32), JSON.stringify({ legacy: true }), Date.now(), Date.now(),
      );
    });

    const signerPolicy = { activeKeyId: "signer", verifyOnlyUntil: {} };
    await expect(createTenantDirectorySignerAssertion(signerKeys, "signer", {
      operation: "provisionExecutionKey",
      tenantId,
      keyId: "replacement-key",
      projectId: null,
      taskId: null,
      startReservationId: null,
      requestDigest: null,
      messageDigest: null,
      nowMs: Date.now(),
    }, signerPolicy)).resolves.toMatch(/^tds1[.]/);

    const operationId = "emergency-op-001";
    const operationTarget = target(operationId, "compromised-key", "replacement-key");
    const now = Date.now();
    const firstAssertion = await assertion(now, operationTarget);
    const firstAttempt = await runInDurableObject(stub, async instance => {
      try {
        await instance.emergencyReplaceExecutionSigningKey({
          tenantId, ...operationTarget, assertion: firstAssertion, now,
        });
        return { code: null };
      } catch (error) {
        return { code: error.code ?? null };
      }
    });
    expect(firstAttempt).toEqual({ code: "EXECUTION_START_SIGNER_UNAVAILABLE" });

    const quarantined = await runInDurableObject(stub, instance => ({
      oldStatus: instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, "compromised-key",
      ).one().status,
      newStatus: instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, "replacement-key",
      ).one().status,
      operationStatus: instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_directory_emergency_key_replacements WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).one().status,
      activeCount: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'",
        tenantId,
      ).one().count),
    }));
    expect(quarantined).toEqual({
      oldStatus: "revoked",
      newStatus: "provisioning",
      operationStatus: "provisioning",
      activeCount: 0,
    });

    const envelope = {
      version: 1,
      tenantId,
      keyId: "replacement-key",
      wrappingKeyId: "master-v1",
      publicKey: encoded(32),
      kdfSalt: encoded(32),
      iv: encoded(12),
      wrappedPrivateKey: encoded(64),
    };
    await runInDurableObject(stub, instance => {
      instance.env.ADMISSION_SIGNER = {
        async fetch() {
          return new Response(JSON.stringify(envelope), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      };
    });
    const retryNow = Date.now();
    const retryAssertion = await assertion(retryNow, operationTarget);
    const result = await runInDurableObject(stub, instance =>
      instance.emergencyReplaceExecutionSigningKey({
        tenantId, ...operationTarget, assertion: retryAssertion, now: retryNow,
      }),
    );
    expect(result).toMatchObject({
      replaced: true,
      replay: false,
      previousKey: { keyId: "compromised-key", status: "revoked" },
      activeKey: { keyId: "replacement-key", status: "active" },
    });
    const replayNow = Date.now();
    const replayAssertion = await assertion(replayNow, operationTarget);
    const replayResult = await runInDurableObject(stub, instance =>
      instance.emergencyReplaceExecutionSigningKey({
        tenantId, ...operationTarget, assertion: replayAssertion, now: replayNow,
      }),
    );
    expect(replayResult).toMatchObject({ replaced: true, replay: true });

    const finalState = await runInDurableObject(stub, instance => ({
      oldStatus: instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, "compromised-key",
      ).one().status,
      newStatus: instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND key_id=?",
        tenantId, "replacement-key",
      ).one().status,
      operationStatus: instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_directory_emergency_key_replacements WHERE tenant_id=? AND operation_id=?",
        tenantId, operationId,
      ).one().status,
      activeCount: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_directory_execution_signing_keys WHERE tenant_id=? AND status='active'",
        tenantId,
      ).one().count),
    }));
    expect(finalState).toEqual({
      oldStatus: "revoked",
      newStatus: "active",
      operationStatus: "completed",
      activeCount: 1,
    });
  });
});
