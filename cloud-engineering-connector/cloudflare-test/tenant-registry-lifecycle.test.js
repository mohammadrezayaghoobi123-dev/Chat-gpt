import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantRegistryAssertion } from "../identity/tenant-registry-assertion.js";

const keys = { registryA: "c".repeat(64) };
const keyPolicy = { activeKid: "registryA", verifyOnlyUntil: {} };
const digest = "d".repeat(64);

async function configure(stub) {
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEYS = JSON.stringify(keys);
    instance.env.TENANT_REGISTRY_ADMIN_ASSERTION_KEY_POLICY = JSON.stringify(keyPolicy);
  });
}

async function assertion(operation, tenantId, target) {
  return createTenantRegistryAssertion(keys, "registryA", {
    subject: "tenant-registry-provisioner",
    operation,
    environment: "staging",
    tenantId,
    target,
    nowMs: Date.now(),
  });
}

async function registerActiveTenant(stub, tenantId) {
  const changeId = "register-" + tenantId;
  const target = {
    changeId,
    lifecycleState: "pending",
    policyVersion: "policy-v1",
    namespaceBindingDigest: digest,
  };
  await stub.registerTenant({
    tenantId,
    changeId,
    policyVersion: target.policyVersion,
    namespaceBindingDigest: digest,
    assertion: await assertion("registerTenant", tenantId, target),
  });
  await runInDurableObject(stub, instance => {
    instance.ctx.storage.sql.exec(
      "UPDATE tenant_registry_tenants SET lifecycle_state = 'active' WHERE tenant_id = ?",
      tenantId,
    );
  });
}

describe("TenantRegistry lifecycle fence", () => {
  it("atomically moves active to suspending with revision, JTI, receipt, and audit", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("lifecycle-suspend-atomic"));
    await configure(stub);
    await registerActiveTenant(stub, "tenant-lifecycle-001");
    const target = {
      changeId: "suspend-tenant-001",
      expectedTenantRevision: 1,
      targetState: "suspending",
      reasonCode: "owner_requested",
    };
    const token = await assertion("transitionTenant", "tenant-lifecycle-001", target);
    const result = await stub.transitionTenant({
      tenantId: "tenant-lifecycle-001",
      expectedTenantRevision: 1,
      changeId: target.changeId,
      targetState: target.targetState,
      reasonCode: target.reasonCode,
      assertion: token,
    });

    expect(result).toMatchObject({
      tenantId: "tenant-lifecycle-001",
      lifecycleState: "suspending",
      tenantRevision: 2,
      catalogRevision: 2,
      replayed: false,
    });
    expect(await stub.getTenant("tenant-lifecycle-001")).toMatchObject({
      lifecycle_state: "suspending",
      tenant_revision: 2,
    });
    expect(await stub.getAuditEvents("tenant-lifecycle-001")).toHaveLength(2);
  });

  it("rejects stale revisions without consuming the assertion or mutating state", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("lifecycle-stale-revision"));
    await configure(stub);
    await registerActiveTenant(stub, "tenant-lifecycle-002");
    const target = {
      changeId: "suspend-stale-002",
      expectedTenantRevision: 0,
      targetState: "suspending",
      reasonCode: "owner_requested",
    };
    const token = await assertion("transitionTenant", "tenant-lifecycle-002", target);
    const code = await runInDurableObject(stub, async instance => {
      try {
        await instance.transitionTenant({
          tenantId: "tenant-lifecycle-002",
          expectedTenantRevision: 0,
          changeId: target.changeId,
          targetState: target.targetState,
          reasonCode: target.reasonCode,
          assertion: token,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(code).toBe("TENANT_REGISTRY_REVISION_CONFLICT");
    expect(await stub.getTenant("tenant-lifecycle-002")).toMatchObject({
      lifecycle_state: "active",
      tenant_revision: 1,
    });
    expect(await stub.getAuditEvents("tenant-lifecycle-002")).toHaveLength(1);
    const counts = await runInDurableObject(stub, instance => ({
      jtis: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_assertion_jtis WHERE tenant_id = ?",
        "tenant-lifecycle-002",
      ).one().count),
      receipts: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_change_receipts WHERE tenant_id = ?",
        "tenant-lifecycle-002",
      ).one().count),
      events: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_events WHERE tenant_id = ?",
        "tenant-lifecycle-002",
      ).one().count),
    }));
    expect(counts).toEqual({ jtis: 1, receipts: 1, events: 1 });
  });

  it("does not allow a direct active-to-suspended transition that bypasses the fence", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("lifecycle-no-bypass"));
    await configure(stub);
    await registerActiveTenant(stub, "tenant-lifecycle-003");
    const target = {
      changeId: "suspend-direct-003",
      expectedTenantRevision: 1,
      targetState: "suspended",
      reasonCode: "owner_requested",
    };
    const token = await assertion("transitionTenant", "tenant-lifecycle-003", target);
    const code = await runInDurableObject(stub, async instance => {
      try {
        await instance.transitionTenant({
          tenantId: "tenant-lifecycle-003",
          expectedTenantRevision: 1,
          changeId: target.changeId,
          targetState: target.targetState,
          reasonCode: target.reasonCode,
          assertion: token,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(code).toBe("TENANT_REGISTRY_TRANSITION_REJECTED");
    expect(await stub.getTenant("tenant-lifecycle-003")).toMatchObject({
      lifecycle_state: "active",
      tenant_revision: 1,
    });
    const counts = await runInDurableObject(stub, instance => ({
      jtis: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_assertion_jtis WHERE tenant_id = ?",
        "tenant-lifecycle-003",
      ).one().count),
      receipts: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_change_receipts WHERE tenant_id = ?",
        "tenant-lifecycle-003",
      ).one().count),
      events: Number(instance.ctx.storage.sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_registry_events WHERE tenant_id = ?",
        "tenant-lifecycle-003",
      ).one().count),
    }));
    expect(counts).toEqual({ jtis: 1, receipts: 1, events: 1 });
  });
  it("fails closed when suspension drain evidence is not implemented", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("lifecycle-drain-gate"));
    await configure(stub);
    await registerActiveTenant(stub, "tenant-lifecycle-004");
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_tenants SET lifecycle_state = 'suspending' WHERE tenant_id = ?",
        "tenant-lifecycle-004",
      );
    });
    const target = {
      changeId: "suspend-finalize-004",
      expectedTenantRevision: 1,
      targetState: "suspended",
      reasonCode: "drain_requested",
    };
    const token = await assertion("transitionTenant", "tenant-lifecycle-004", target);
    const code = await runInDurableObject(stub, async instance => {
      try {
        await instance.transitionTenant({
          tenantId: "tenant-lifecycle-004",
          expectedTenantRevision: 1,
          changeId: target.changeId,
          targetState: target.targetState,
          reasonCode: target.reasonCode,
          assertion: token,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(code).toBe("TENANT_REGISTRY_TRANSITION_GATE_CLOSED");
    expect(await stub.getTenant("tenant-lifecycle-004")).toMatchObject({
      lifecycle_state: "suspending",
      tenant_revision: 1,
    });
    expect(await stub.getAuditEvents("tenant-lifecycle-004")).toHaveLength(1);
  });

  it("rejects JTI replay when its durable change receipt is missing", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("lifecycle-replay-receipt-corrupt"));
    await configure(stub);
    await registerActiveTenant(stub, "tenant-lifecycle-005");
    const target = {
      changeId: "suspend-replay-005",
      expectedTenantRevision: 1,
      targetState: "suspending",
      reasonCode: "owner_requested",
    };
    const token = await assertion("transitionTenant", "tenant-lifecycle-005", target);
    await stub.transitionTenant({
      tenantId: "tenant-lifecycle-005",
      expectedTenantRevision: 1,
      changeId: target.changeId,
      targetState: target.targetState,
      reasonCode: target.reasonCode,
      assertion: token,
    });
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_change_receipts_no_delete");
      instance.ctx.storage.sql.exec(
        "DELETE FROM tenant_registry_change_receipts WHERE change_id = ?",
        target.changeId,
      );
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_registry_change_receipts_no_delete " +
        "BEFORE DELETE ON tenant_registry_change_receipts BEGIN " +
        "SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
      );
    });
    const code = await runInDurableObject(stub, async instance => {
      try {
        await instance.transitionTenant({
          tenantId: "tenant-lifecycle-005",
          expectedTenantRevision: 1,
          changeId: target.changeId,
          targetState: target.targetState,
          reasonCode: target.reasonCode,
          assertion: token,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(code).toBe("TENANT_REGISTRY_STATE_CORRUPT");
    expect(await stub.getTenant("tenant-lifecycle-005")).toMatchObject({
      lifecycle_state: "suspending",
      tenant_revision: 2,
    });
    expect(await stub.getAuditEvents("tenant-lifecycle-005")).toHaveLength(2);
  });

  it("rejects semantic change replay when the stored receipt result disagrees with its event", async () => {
    const stub = env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("lifecycle-semantic-replay-corrupt"));
    await configure(stub);
    await registerActiveTenant(stub, "tenant-lifecycle-006");
    const target = {
      changeId: "suspend-semantic-006",
      expectedTenantRevision: 1,
      targetState: "suspending",
      reasonCode: "owner_requested",
    };
    const firstToken = await assertion("transitionTenant", "tenant-lifecycle-006", target);
    await stub.transitionTenant({
      tenantId: "tenant-lifecycle-006",
      expectedTenantRevision: 1,
      changeId: target.changeId,
      targetState: target.targetState,
      reasonCode: target.reasonCode,
      assertion: firstToken,
    });
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_registry_change_receipts_no_update");
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_registry_change_receipts SET result_json = ? WHERE change_id = ?",
        JSON.stringify({
          tenantId: "tenant-lifecycle-006",
          environment: "staging",
          lifecycleState: "active",
          tenantRevision: 1,
          catalogRevision: 1,
          eventId: "forged-event",
        }),
        target.changeId,
      );
      instance.ctx.storage.sql.exec(
        "CREATE TRIGGER tenant_registry_change_receipts_no_update " +
        "BEFORE UPDATE ON tenant_registry_change_receipts BEGIN " +
        "SELECT RAISE(ABORT, 'tenant registry change receipts are append-only'); END",
      );
    });
    const secondToken = await assertion("transitionTenant", "tenant-lifecycle-006", target);
    const code = await runInDurableObject(stub, async instance => {
      try {
        await instance.transitionTenant({
          tenantId: "tenant-lifecycle-006",
          expectedTenantRevision: 1,
          changeId: target.changeId,
          targetState: target.targetState,
          reasonCode: target.reasonCode,
          assertion: secondToken,
        });
        return null;
      } catch (error) {
        return error.code ?? null;
      }
    });
    expect(code).toBe("TENANT_REGISTRY_STATE_CORRUPT");
    expect(await stub.getTenant("tenant-lifecycle-006")).toMatchObject({
      lifecycle_state: "suspending",
      tenant_revision: 2,
    });
    expect(await stub.getAuditEvents("tenant-lifecycle-006")).toHaveLength(2);
  });

});
