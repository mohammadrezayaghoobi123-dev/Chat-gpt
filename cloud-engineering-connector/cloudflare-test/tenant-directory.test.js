import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  authorizeProjectAction,
  resolvePrincipal,
  resolveTenantContext,
} from "../identity/tenant-context.js";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";

function adaptersFor(selectedTenantId) {
  return createTenantDirectoryAdapters(env.TENANT_DIRECTORY, selectedTenantId);
}

async function configureDirectory(selectedTenantId, keySet) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(selectedTenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = keySet;
  });
}

async function adminAssertion(keySet, operation, tenantId, projectId, nowMs, target) {
  return createTenantDirectoryAdminAssertion(keySet, "test", {
    subject: "tenant-directory-provisioner",
    operation,
    tenantId,
    projectId,
    nowMs,
    target,
  });
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

describe("persistent Tenant Directory", () => {
  it("defaults to deny when membership or project policy is absent", async () => {
    const adapters = adaptersFor("tenant-alpha");
    await expect(adapters.membershipStore.getActiveMembership({
      principalId: "principal-01",
      tenantId: "tenant-alpha",
    })).resolves.toBeNull();
    const decision = await adapters.authorizationStore.authorizeProjectAction({
      principalId: "principal-01",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      action: "project.read",
      resource: null,
      resourceDigest: await sha256("null"),
    });
    expect(decision).toMatchObject({
      effect: "deny",
      principalId: "principal-01",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      action: "project.read",
      policyVersion: "default-deny-v1",
    });
  });

  it("persists membership and project policy and integrates with the provider-neutral context boundary", async () => {
    const adapters = adaptersFor("tenant-alpha");
    const keySet = JSON.stringify({ test: "a".repeat(64) });
    const now = 1_800_000_000_000;
    await configureDirectory("tenant-alpha", keySet);
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", "tenant-alpha", null, now, { principalId: "principal-01", membershipId: "membership-01", role: "tenant-member", status: "active", expectedVersion: 0 }),
      tenantId: "tenant-alpha",
      principalId: "principal-01",
      membershipId: "membership-01",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
      now,
    });
    await expect(adapters.membershipStore.getActiveMembership({
      principalId: "principal-01",
      tenantId: "tenant-alpha",
    })).resolves.toMatchObject({
      principalId: "principal-01",
      tenantId: "tenant-alpha",
      membershipId: "membership-01",
      role: "tenant-member",
      status: "active",
    });

    const resourceDigest = await sha256("null");
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", "tenant-alpha", "project-red", now + 1, { projectId: "project-red", principalId: "principal-01", action: "project.read", resourceDigest, effect: "allow", policyVersion: "policy-v1", status: "active", expectedVersion: 0 }),
      tenantId: "tenant-alpha",
      projectId: "project-red",
      principalId: "principal-01",
      action: "project.read",
      resourceDigest,
      effect: "allow",
      policyVersion: "policy-v1",
      status: "active",
      expectedVersion: 0,
      now: now + 1,
    });

    const principal = await resolvePrincipal({
      credential: "opaque-session",
      authenticator: { async authenticate() { return { authenticated: true, principalId: "principal-01", type: "human" }; } },
    });
    const tenantContext = await resolveTenantContext({
      principal,
      tenantSelector: "tenant-alpha",
      membershipStore: adapters.membershipStore,
    });
    const result = await authorizeProjectAction({
      principal,
      tenantContext,
      projectSelector: "project-red",
      action: "project.read",
      authorizationStore: adapters.authorizationStore,
    });
    expect(result).toMatchObject({
      principalId: "principal-01",
      tenantId: "tenant-alpha",
      projectId: "project-red",
      action: "project.read",
      policyVersion: "policy-v1",
    });

    const directoryStub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName("tenant-alpha"));
    await runInDurableObject(directoryStub, instance => {
      const sql = instance.ctx.storage.sql;
      const events = sql.exec(
        "SELECT operation, before_version, after_version FROM tenant_directory_audit_events ORDER BY sequence",
      ).toArray();
      expect(events).toEqual([
        { operation: "upsertMembership", before_version: null, after_version: 1 },
        { operation: "upsertProjectPolicy", before_version: null, after_version: 1 },
      ]);
      expect(() => sql.exec(
        "UPDATE tenant_directory_audit_events SET operation='tampered' WHERE sequence=1",
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_directory_audit_events WHERE sequence=1",
      )).toThrow();
    });
  });

  it("does not expose one tenant's membership or project policy through another tenant directory", async () => {
    const alpha = adaptersFor("tenant-alpha");
    const beta = adaptersFor("tenant-beta");
    const keySet = JSON.stringify({ test: "b".repeat(64) });
    const now = 1_800_000_000_000;
    await configureDirectory("tenant-alpha", keySet);
    await alpha.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", "tenant-alpha", null, now, { principalId: "principal-shared", membershipId: "membership-alpha", role: "tenant-member", status: "active", expectedVersion: 0 }),
      tenantId: "tenant-alpha",
      principalId: "principal-shared",
      membershipId: "membership-alpha",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
      now,
    });
    await expect(beta.membershipStore.getActiveMembership({
      principalId: "principal-shared",
      tenantId: "tenant-beta",
    })).resolves.toBeNull();
    const denied = await beta.authorizationStore.authorizeProjectAction({
      principalId: "principal-shared",
      tenantId: "tenant-beta",
      projectId: "project-blue",
      action: "project.read",
      resource: null,
      resourceDigest: await sha256("null"),
    });
    expect(denied.effect).toBe("deny");
  });

  it("rejects admin assertions replayed across tenant or operation boundaries", async () => {
    const adapters = adaptersFor("tenant-alpha");
    const keySet = JSON.stringify({ test: "c".repeat(64) });
    const now = 1_800_000_000_000;
    await configureDirectory("tenant-alpha", keySet);
    const token = await adminAssertion(keySet, "upsertMembership", "tenant-alpha", null, now, { principalId: "principal-02", membershipId: "membership-02", role: "tenant-member", status: "active", expectedVersion: 0 });
    await expect(adapters.provisioningStore.upsertMembership({
      assertion: token,
      tenantId: "tenant-beta",
      principalId: "principal-02",
      membershipId: "membership-02",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
      now,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });

    const wrongOperationToken = await adminAssertion(keySet, "upsertProjectPolicy", "tenant-alpha", "project-red", now + 1, { projectId: "project-red", principalId: "principal-02", action: "project.read", resourceDigest: await sha256("null"), effect: "allow", policyVersion: "policy-v1", status: "active", expectedVersion: 0 });
    await expect(adapters.provisioningStore.upsertMembership({
      assertion: wrongOperationToken,
      tenantId: "tenant-alpha",
      principalId: "principal-02",
      membershipId: "membership-02",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
      now: now + 1,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });

    const targetBoundToken = await adminAssertion(keySet, "upsertMembership", "tenant-alpha", null, now + 2, {
      principalId: "principal-02", membershipId: "membership-02", role: "tenant-member",
      status: "active", expectedVersion: 0,
    });
    await expect(adapters.provisioningStore.upsertMembership({
      assertion: targetBoundToken,
      tenantId: "tenant-alpha",
      principalId: "principal-03",
      membershipId: "membership-03",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
      now: now + 2,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });
  });

  it("revokes membership persistently and immediately restores default deny", async () => {
    const adapters = adaptersFor("tenant-revoke");
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = 1_800_000_000_000;
    await configureDirectory("tenant-revoke", keySet);
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", "tenant-revoke", null, now, { principalId: "principal-revoke", membershipId: "membership-revoke", role: "tenant-member", status: "active", expectedVersion: 0 }),
      tenantId: "tenant-revoke",
      principalId: "principal-revoke",
      membershipId: "membership-revoke",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
      now,
    });
    const resourceDigest = await sha256("null");
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", "tenant-revoke", "project-red", now + 1, { projectId: "project-red", principalId: "principal-revoke", action: "project.read", resourceDigest, effect: "allow", policyVersion: "revoke-test-v1", status: "active", expectedVersion: 0 }),
      tenantId: "tenant-revoke",
      projectId: "project-red",
      principalId: "principal-revoke",
      action: "project.read",
      resourceDigest,
      effect: "allow",
      policyVersion: "revoke-test-v1",
      status: "active",
      expectedVersion: 0,
      now: now + 1,
    });
    await adapters.provisioningStore.revokeMembership({
      assertion: await adminAssertion(keySet, "revokeMembership", "tenant-revoke", null, now + 2, { principalId: "principal-revoke", expectedVersion: 1 }),
      tenantId: "tenant-revoke",
      principalId: "principal-revoke",
      expectedVersion: 1,
      now: now + 2,
    });
    await expect(adapters.membershipStore.getActiveMembership({
      principalId: "principal-revoke",
      tenantId: "tenant-revoke",
    })).resolves.toBeNull();

    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", "tenant-revoke", null, now + 3, { principalId: "principal-revoke", membershipId: "membership-revoke", role: "tenant-member", status: "active", expectedVersion: 2 }),
      tenantId: "tenant-revoke",
      principalId: "principal-revoke",
      membershipId: "membership-revoke",
      role: "tenant-member",
      status: "active",
      expectedVersion: 2,
      now: now + 3,
    });
    const reactivatedDecision = await adapters.authorizationStore.authorizeProjectAction({
      principalId: "principal-revoke",
      tenantId: "tenant-revoke",
      projectId: "project-red",
      action: "project.read",
      resource: null,
      resourceDigest,
    });
    expect(reactivatedDecision.effect).toBe("deny");
  });

  it("migrates legacy policy scopes to epoch one once and preserves later high-water values", async () => {
    const tenantId = "tenant-epoch-migration-current-main";
    const principalId = "principal-epoch-migration-current-main";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "b".repeat(64) });
    const now = 1_800_140_000_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId,
      membershipId: "membership-epoch-migration-current-main",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, membership),
      tenantId,
      ...membership,
      now,
    });

    const resourceDigest = await sha256("migration-resource-current-main");
    const policy = {
      projectId: "project-epoch-migration-current-main",
      principalId,
      action: "project.read",
      resourceDigest,
      effect: "allow",
      policyVersion: "migration-v1",
      status: "active",
      expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, policy.projectId, now + 1_000, policy),
      tenantId,
      ...policy,
      now: now + 1_000,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const migrated = await runInDurableObject(stub, instance => {
      instance.ensureSchema();
      const sql = instance.ctx.storage.sql;
      const epochTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_policy_scope_epochs'",
      ).toArray()[0];
      const epoch = epochTable
        ? sql.exec(
            "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
            tenantId, policy.projectId, principalId, policy.action,
          ).toArray()[0]?.epoch ?? null
        : null;
      if (epochTable && epoch !== null) {
        sql.exec(
          "UPDATE tenant_policy_scope_epochs SET epoch=7 WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
          tenantId, policy.projectId, principalId, policy.action,
        );
        instance.ensureSchema();
      }
      const preserved = epochTable
        ? sql.exec(
            "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
            tenantId, policy.projectId, principalId, policy.action,
          ).toArray()[0]?.epoch ?? null
        : null;
      return {
        schema: instance.ping(),
        epochTablePresent: Boolean(epochTable),
        initialEpoch: epoch,
        preservedEpoch: preserved,
      };
    });

    expect(migrated).toEqual({
      schema: { ok: true, schemaVersion: 2 },
      epochTablePresent: true,
      initialEpoch: 1,
      preservedEpoch: 7,
    });
  });

  it("fails closed instead of reconstructing a missing schema-v2 epoch after reinitialization", async () => {
    const tenantId = "tenant-epoch-row-restart-corruption";
    const principalId = "principal-epoch-row-restart-corruption";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = 1_800_150_000_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId,
      membershipId: "membership-epoch-row-restart-corruption",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, membership),
      tenantId,
      ...membership,
      now,
    });

    const resourceDigest = await sha256("epoch-row-restart-corruption");
    const policy = {
      projectId: "project-epoch-row-restart-corruption",
      principalId,
      action: "project.read",
      resourceDigest,
      effect: "allow",
      policyVersion: "epoch-row-v1",
      status: "active",
      expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, policy.projectId, now + 1_000, policy),
      tenantId,
      ...policy,
      now: now + 1_000,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const outcome = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "CREATE TABLE IF NOT EXISTS tenant_policy_scope_epochs (" +
        "tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, principal_id TEXT NOT NULL, action TEXT NOT NULL, " +
        "epoch INTEGER NOT NULL CHECK(epoch > 0), updated_at INTEGER NOT NULL, " +
        "PRIMARY KEY(tenant_id, project_id, principal_id, action))",
      );
      sql.exec(
        "INSERT OR REPLACE INTO tenant_policy_scope_epochs(tenant_id, project_id, principal_id, action, epoch, updated_at) VALUES(?, ?, ?, ?, 1, ?)",
        tenantId, policy.projectId, principalId, policy.action, now + 1_000,
      );
      sql.exec(
        "INSERT OR REPLACE INTO tenant_directory_schema_migrations(version, applied_at) VALUES(2, ?)",
        now + 2_000,
      );
      sql.exec(
        "DELETE FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, policy.projectId, principalId, policy.action,
      );

      let errorCode = null;
      try {
        // This is the same initializer called by the Durable Object constructor.
        instance.ensureSchema();
      } catch (error) {
        errorCode = error?.code ?? null;
      }
      const epochCount = Number(sql.exec(
        "SELECT COUNT(*) AS count FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, policy.projectId, principalId, policy.action,
      ).one().count);
      return { errorCode, epochCount, schema: instance.ping() };
    });

    expect(outcome).toEqual({
      errorCode: "TENANT_DIRECTORY_SCHEMA_CORRUPT",
      epochCount: 0,
      schema: { ok: false, schemaVersion: 2 },
    });
  });

});