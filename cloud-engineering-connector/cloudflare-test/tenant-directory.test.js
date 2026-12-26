import { env } from "cloudflare:workers";
import { rewindRegistryScopeLifecycleV20, rewindRegistryTerminalAckV21 } from "./tenant-directory-schema-test-helpers.js";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  authorizeProjectAction,
  resolvePrincipal,
  resolveTenantContext,
} from "../identity/tenant-context.js";
import { createTenantDirectoryAdminAssertion, verifyTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";
import {
  configureMembershipRevocationRuntimeProofs,
  configureMembershipRevocationTransitionSigner as configureTransitionSigner,
} from "./membership-revocation-test-helper.js";
import { verifyTenantMembershipAssertion } from "../orchestrator-membership-identity.js";
import { createAgentWorkerAssertion } from "../orchestrator-worker-identity.js";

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

async function prepareRevocationFixture(tenantId, adminKeySet, keyId) {
  await configureDirectory(tenantId, adminKeySet);
  const signer = await configureTransitionSigner(tenantId, keyId);
  return {
    tenantId,
    adminKeySet,
    adapters: adaptersFor(tenantId),
    ledger: env.ORCHESTRATOR_LEDGER.get(env.ORCHESTRATOR_LEDGER.idFromName(tenantId)),
    registry: signer.registry,
    now: Date.now(),
  };
}

async function provisionRevocationMembership(fixture, principalId, membershipId, now) {
  await fixture.adapters.provisioningStore.upsertMembership({
    assertion: await adminAssertion(fixture.adminKeySet, "upsertMembership", fixture.tenantId, null, now, {
      principalId, membershipId, role: "tenant-member", status: "active", expectedVersion: 0,
    }),
    tenantId: fixture.tenantId,
    principalId,
    membershipId,
    role: "tenant-member",
    status: "active",
    expectedVersion: 0,
    now,
  });
}

async function beginRevocation(fixture, principalId, transitionId, now) {
  return fixture.adapters.provisioningStore.beginMembershipRevocation({
    assertion: await adminAssertion(fixture.adminKeySet, "beginMembershipRevocation", fixture.tenantId, null, now, {
      principalId, expectedVersion: 1, transitionId,
    }),
    tenantId: fixture.tenantId,
    principalId,
    expectedVersion: 1,
    transitionId,
    now,
  });
}

describe("Tenant Directory admin HMAC key policy", () => {
  const nowMs = Date.now();
  const expected = {
    subject: "tenant-directory-provisioner",
    operation: "upsertMembership",
    tenantId: "tenant-admin-key-policy",
    projectId: null,
    nowMs,
    target: { principalId: "principal-policy", expectedVersion: 0 },
  };
  const oldKeySet = JSON.stringify({ old: "a".repeat(64) });
  const activeKeySet = JSON.stringify({ old: "a".repeat(64), current: "b".repeat(64) });
  const overlapPolicy = {
    activeKid: "current",
    verifyOnlyUntil: { old: nowMs + 60_000 },
  };

  it("allows an old assertion only during an explicit bounded verification overlap", async () => {
    const oldToken = await createTenantDirectoryAdminAssertion(oldKeySet, "old", expected);
    await expect(verifyTenantDirectoryAdminAssertion(activeKeySet, oldToken, expected, overlapPolicy))
      .resolves.toMatchObject({ operation: "upsertMembership", tenantId: expected.tenantId });
    const currentToken = await createTenantDirectoryAdminAssertion(activeKeySet, "current", expected, overlapPolicy);
    await expect(verifyTenantDirectoryAdminAssertion(activeKeySet, currentToken, expected, overlapPolicy))
      .resolves.toMatchObject({ operation: "upsertMembership" });
  });

  it("rejects an ungoverned multi-key ring", async () => {
    const token = await createTenantDirectoryAdminAssertion(oldKeySet, "old", expected);
    await expect(verifyTenantDirectoryAdminAssertion(activeKeySet, token, expected))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });
  });

  it("rejects expired verification keys and overlap beyond thirty days", async () => {
    const oldToken = await createTenantDirectoryAdminAssertion(oldKeySet, "old", expected);
    const expiredPolicy = { activeKid: "current", verifyOnlyUntil: { old: nowMs - 1 } };
    await expect(verifyTenantDirectoryAdminAssertion(activeKeySet, oldToken, expected, expiredPolicy))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });
    const activeToken = await createTenantDirectoryAdminAssertion(activeKeySet, "current", expected, expiredPolicy);
    await expect(verifyTenantDirectoryAdminAssertion(activeKeySet, activeToken, expected, expiredPolicy))
      .resolves.toMatchObject({ operation: "upsertMembership" });
    await expect(createTenantDirectoryAdminAssertion(activeKeySet, "current", expected, {
      activeKid: "current", verifyOnlyUntil: { old: nowMs + 30 * 24 * 60 * 60 * 1000 + 1 },
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });
  });
});

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

describe("TenantDirectory signed membership assertions", () => {
  it("issues only short-lived assertions for the exact active membership and fails closed without signer material", async () => {
    const tenantId = "tenant-membership-assertion";
    const principalId = "principal-membership-assertion";
    const membershipId = "membership-assertion-01";
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = Date.now();
    const adapters = adaptersFor(tenantId);
    await configureDirectory(tenantId, keySet);
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, {
        principalId, membershipId, role: "tenant-member", status: "active", expectedVersion: 0,
      }),
      tenantId, principalId, membershipId, role: "tenant-member",
      status: "active", expectedVersion: 0, now,
    });

    const signer = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"],
    );
    const privateKey = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signer.privateKey));
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", signer.publicKey));
    const encode = bytes => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
    };
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const projectId = "project-membership-assertion";
    const workerKeySet = JSON.stringify({ test: "e".repeat(64) });
    const workerAssertion = await createAgentWorkerAssertion(workerKeySet, "test", {
      subject: "orchestrator-ledger",
      operation: "issueMembershipAssertion",
      tenantId,
      projectId,
      taskId: null,
      nowMs: Date.now(),
    });
    let token;
    await runInDurableObject(stub, async instance => {
      instance.env.LEDGER_WORKER_ASSERTION_KEYS = workerKeySet;
      await expect(instance.issueMembershipAssertion({
        projectId, tenantId, principalId, membershipId, membershipVersion: 1,
      })).rejects.toMatchObject({ code: "AUTHENTICATED_LEDGER_REQUIRED" });
      await expect(instance.issueMembershipAssertion({
        assertion: workerAssertion, projectId, tenantId, principalId, membershipId, membershipVersion: 1,
      })).rejects.toMatchObject({ code: "TENANT_MEMBERSHIP_SIGNER_UNAVAILABLE" });
      instance.env.TENANT_MEMBERSHIP_SIGNING_KEY_ID = "membership-key-1";
      instance.env.TENANT_MEMBERSHIP_SIGNING_PRIVATE_KEY_PKCS8_B64URL = encode(privateKey);
      token = await instance.issueMembershipAssertion({
        assertion: workerAssertion, projectId, tenantId, principalId, membershipId, membershipVersion: 1,
      });
    });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const registry = JSON.stringify({
      "membership-key-1": {
        notAfter: nowSeconds + 3600,
        notBefore: nowSeconds - 60,
        publicKey: encode(publicKey),
        purpose: "tenant-membership-authority",
        status: "ACTIVE",
      },
    });
    await expect(verifyTenantMembershipAssertion(registry, token, {
      tenantId, principalId, membershipId, membershipVersion: 1, authorizationEpoch: 0,
    }, Date.now())).resolves.toMatchObject({ status: "ACTIVE", membershipVersion: 1 });

    await expect(verifyTenantMembershipAssertion(registry, token, {
      tenantId, principalId, membershipId, membershipVersion: 2, authorizationEpoch: 0,
    }, Date.now())).rejects.toMatchObject({ code: "TENANT_MEMBERSHIP_ASSERTION_REQUIRED" });

    await runInDurableObject(stub, async instance => {
      await expect(instance.issueMembershipAssertion({
        assertion: workerAssertion, projectId, tenantId, principalId, membershipId, membershipVersion: 2,
      })).rejects.toMatchObject({ code: "TENANT_MEMBERSHIP_ASSERTION_STALE" });
    });
  });
});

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
      expectedMembershipVersion: 1,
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
      expectedMembershipVersion: 1,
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

  it("suspends membership and disables policies while the Ledger revocation fence is pending", async () => {
    const adapters = adaptersFor("tenant-revoke");
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = 1_800_000_000_000;
    await configureDirectory("tenant-revoke", keySet);
    await configureTransitionSigner("tenant-revoke");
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
    const revokeTarget = {
      principalId: "principal-revoke",
      expectedVersion: 1,
      transitionId: "tenant-revoke-transition-000001",
    };
    await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(keySet, "beginMembershipRevocation", "tenant-revoke", null, now + 2, revokeTarget),
      tenantId: "tenant-revoke",
      ...revokeTarget,
      now: now + 2,
    });
    await expect(adapters.membershipStore.getActiveMembership({
      principalId: "principal-revoke",
      tenantId: "tenant-revoke",
    })).resolves.toBeNull();

    const reactivationTarget = {
      principalId: "principal-revoke", membershipId: "membership-revoke",
      role: "tenant-member", status: "active", expectedVersion: 2,
    };
    await expect(adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", "tenant-revoke", null, now + 3, reactivationTarget),
      tenantId: "tenant-revoke", ...reactivationTarget, now: now + 3,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_REVOCATION_PENDING" });
    const reactivatedDecision = await adapters.authorizationStore.authorizeProjectAction({
      principalId: "principal-revoke",
      tenantId: "tenant-revoke",
      projectId: "project-red",
      action: "project.read",
      resource: null,
      resourceDigest,
      expectedMembershipVersion: 2,
    });
    expect(reactivatedDecision.effect).toBe("deny");
  });

  it("migrates legacy policy scopes to epoch one once and preserves later high-water values", async () => {
    const tenantId = "tenant-epoch-migration-current-main";
    const principalId = "principal-epoch-migration-current-main";
    const projectId = "project-epoch-migration-current-main";
    const action = "project.read";
    const resourceDigest = "a".repeat(64);
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));

    const migrated = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      // The constructor has initialized the current schema. Rewind only this
      // isolated test DO to the persisted v1 shape to model an upgrade from legacy data.
      rewindRegistryTerminalAckV21(sql);
      rewindRegistryScopeLifecycleV20(sql);
      sql.exec("DROP TABLE tenant_policy_scope_epochs");
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version > 1");
      sql.exec(
        "INSERT INTO tenant_project_policy_rules(tenant_id, project_id, principal_id, action, resource_digest, effect, policy_version, decision_id, status, version, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, 'allow', 'migration-v1', 'decision-migration-v1', 'active', 1, 1800000000001, 1800000000001)",
        tenantId, projectId, principalId, action, resourceDigest,
      );

      instance.ensureSchema();
      const epochTable = sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_policy_scope_epochs'",
      ).toArray()[0];
      const epoch = epochTable
        ? sql.exec(
            "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
            tenantId, projectId, principalId, action,
          ).toArray()[0]?.epoch ?? null
        : null;
      if (epochTable && epoch !== null) {
        sql.exec(
          "UPDATE tenant_policy_scope_epochs SET epoch=7 WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
          tenantId, projectId, principalId, action,
        );
        instance.ensureSchema();
      }
      const preserved = epochTable
        ? sql.exec(
            "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
            tenantId, projectId, principalId, action,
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
      schema: { ok: true, schemaVersion: 20, membershipRevocationIntegrity: true, membershipRevocationFinalizationIntegrity: true, leaseRenewalReservationIntegrity: true, registryScopeLockLifecycleIntegrity: true },
      epochTablePresent: true,
      initialEpoch: 1,
      preservedEpoch: 7,
    });
  });

  it("fails closed instead of reconstructing a missing schema-v2 epoch after reinitialization", async () => {
    const tenantId = "tenant-epoch-row-restart-corruption";
    const principalId = "principal-epoch-row-restart-corruption";
    const projectId = "project-epoch-row-restart-corruption";
    const action = "project.read";
    const resourceDigest = "d".repeat(64);
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));

    const outcome = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec(
        "INSERT INTO tenant_project_policy_rules(tenant_id, project_id, principal_id, action, resource_digest, effect, policy_version, decision_id, status, version, created_at, updated_at) " +
        "VALUES(?, ?, ?, ?, ?, 'allow', 'epoch-row-v1', 'decision-epoch-row-v1', 'active', 1, 1800000000001, 1800000000001)",
        tenantId, projectId, principalId, action, resourceDigest,
      );
      // The constructor has already initialized schema v2 and its epoch table.
      // Insert and then remove the row to model persisted authorization-history loss.
      sql.exec(
        "INSERT INTO tenant_policy_scope_epochs(tenant_id, project_id, principal_id, action, epoch, updated_at) VALUES(?, ?, ?, ?, 1, ?)",
        tenantId, projectId, principalId, action, 1800000000001,
      );
      sql.exec(
        "DELETE FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, projectId, principalId, action,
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
        tenantId, projectId, principalId, action,
      ).one().count);
      return { errorCode, epochCount, schema: instance.ping() };
    });

    expect(outcome).toEqual({
      errorCode: "TENANT_DIRECTORY_SCHEMA_CORRUPT",
      epochCount: 0,
      schema: { ok: true, schemaVersion: 20, membershipRevocationIntegrity: true, membershipRevocationFinalizationIntegrity: true, leaseRenewalReservationIntegrity: true, registryScopeLockLifecycleIntegrity: true },
    });
  });

  it("increments the policy-scope epoch once per mutation across wildcard and exact rules", async () => {
    const tenantId = "tenant-epoch-mutation";
    const principalId = "principal-epoch";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "e".repeat(64) });
    const now = 1_800_100_000_000;
    await configureDirectory(tenantId, keySet);

    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, {
        principalId, membershipId: "membership-epoch", role: "tenant-member",
        status: "active", expectedVersion: 0,
      }),
      tenantId, principalId, membershipId: "membership-epoch",
      role: "tenant-member", status: "active", expectedVersion: 0, now,
    });

    const upsertPolicy = async ({ resourceDigest, expectedVersion = 0, at }) => {
      const target = {
        projectId: "project-epoch", principalId, action: "project.read",
        resourceDigest, effect: "allow", policyVersion: "epoch-test-v1",
        status: "active", expectedVersion,
      };
      return adapters.provisioningStore.upsertProjectPolicy({
        assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, "project-epoch", at, target),
        tenantId, ...target, now: at,
      });
    };

    const wildcard = await upsertPolicy({ resourceDigest: "*", at: now + 1_000 });
    expect(wildcard.policyScopeEpoch).toBe(1);

    const exactDigest = await sha256(JSON.stringify({ resource: "exact" }));
    const exact = await upsertPolicy({ resourceDigest: exactDigest, at: now + 2_000 });
    expect(exact.policyScopeEpoch).toBe(2);

    const decision = await adapters.authorizationStore.authorizeProjectAction({
      principalId, tenantId, projectId: "project-epoch", action: "project.read",
      resource: { resource: "exact" }, resourceDigest: exactDigest,
      expectedMembershipVersion: 1,
    });
    expect(decision).toMatchObject({
      effect: "allow",
      decisionId: exact.decisionId,
      membershipVersion: 1,
      policyScopeEpoch: 2,
      policyRuleVersion: 1,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await expect(stub.ping()).resolves.toMatchObject({ ok: true, schemaVersion: 20, membershipRevocationFinalizationIntegrity: true });
  });

  it("advances each distinct policy scope once when membership is revoked", async () => {
    const tenantId = "tenant-epoch-revoke";
    const principalId = "principal-epoch-revoke";
    const unaffectedPrincipalId = "principal-epoch-unaffected";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "f".repeat(64) });
    const now = 1_800_110_000_000;
    await configureDirectory(tenantId, keySet);
    await configureTransitionSigner(tenantId);

    const addMembership = async (id, at) => {
      const target = {
        principalId: id, membershipId: "membership-" + id,
        role: "tenant-member", status: "active", expectedVersion: 0,
      };
      return adapters.provisioningStore.upsertMembership({
        assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, at, target),
        tenantId, ...target, now: at,
      });
    };
    await addMembership(principalId, now);
    await addMembership(unaffectedPrincipalId, now + 1_000);

    let policyClock = now + 2_000;
    const addPolicy = async (projectId, subjectId, action, resourceDigest) => {
      const target = {
        projectId, principalId: subjectId, action, resourceDigest,
        effect: "allow", policyVersion: "epoch-revoke-v1",
        status: "active", expectedVersion: 0,
      };
      const at = policyClock;
      policyClock += 1_000;
      return adapters.provisioningStore.upsertProjectPolicy({
        assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, projectId, at, target),
        tenantId, ...target, now: at,
      });
    };

    await addPolicy("project-a", principalId, "project.read", "*");
    await addPolicy("project-a", principalId, "project.read", await sha256("resource-a"));
    await addPolicy("project-a", principalId, "project.write", "*");
    await addPolicy("project-b", principalId, "project.read", "*");
    await addPolicy("project-c", unaffectedPrincipalId, "project.read", "*");

    const revokeTarget = {
      principalId, expectedVersion: 1,
      transitionId: "tenant-epoch-revoke-transition-000001",
    };
    await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(keySet, "beginMembershipRevocation", tenantId, null, policyClock, revokeTarget),
      tenantId, ...revokeTarget, now: policyClock,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const state = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        epochs: sql.exec(
          "SELECT project_id, action, principal_id, epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? ORDER BY project_id, action, principal_id",
          tenantId,
        ).toArray(),
        policies: sql.exec(
          "SELECT project_id, action, resource_digest, status FROM tenant_project_policy_rules WHERE tenant_id=? AND principal_id=? ORDER BY project_id, action, resource_digest",
          tenantId, principalId,
        ).toArray(),
        audit: sql.exec(
          "SELECT details_json FROM tenant_directory_audit_events WHERE tenant_id=? AND operation='beginMembershipRevocation' ORDER BY sequence DESC LIMIT 1",
          tenantId,
        ).toArray()[0],
      };
    });

    expect(state.epochs).toEqual([
      { project_id: "project-a", action: "project.read", principal_id: principalId, epoch: 3 },
      { project_id: "project-a", action: "project.write", principal_id: principalId, epoch: 2 },
      { project_id: "project-b", action: "project.read", principal_id: principalId, epoch: 2 },
      { project_id: "project-c", action: "project.read", principal_id: unaffectedPrincipalId, epoch: 1 },
    ]);
    expect(state.policies.every(row => row.status === "disabled")).toBe(true);
    expect(JSON.parse(state.audit.details_json).affectedPolicyScopes).toHaveLength(3);
    expect(JSON.parse(state.audit.details_json).affectedPolicyScopes).toEqual([
      { projectId: "project-a", action: "project.read", epoch: 3 },
      { projectId: "project-a", action: "project.write", epoch: 2 },
      { projectId: "project-b", action: "project.read", epoch: 2 },
    ]);
  });

  it("atomically rolls back revocation, policy disabling, epochs, and audit evidence", async () => {
    const tenantId = "tenant-epoch-rollback";
    const principalId = "principal-epoch-rollback";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "c".repeat(64) });
    const now = 1_800_120_000_000;
    await configureDirectory(tenantId, keySet);

    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, {
        principalId, membershipId: "membership-rollback", role: "tenant-member",
        status: "active", expectedVersion: 0,
      }),
      tenantId, principalId, membershipId: "membership-rollback",
      role: "tenant-member", status: "active", expectedVersion: 0, now,
    });

    const resourceDigest = await sha256("rollback-resource");
    const policyTarget = {
      projectId: "project-rollback", principalId, action: "project.read",
      resourceDigest, effect: "allow", policyVersion: "rollback-v1",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, "project-rollback", now + 1_000, policyTarget),
      tenantId, ...policyTarget, now: now + 1_000,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const before = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      // The preceding policy upsert created the initial v2 epoch. Abort the
      // subsequent epoch update so the rollback test exercises the real mutation path.
      sql.exec(
        "CREATE TRIGGER test_abort_policy_scope_epoch_update BEFORE UPDATE ON tenant_policy_scope_epochs BEGIN SELECT RAISE(ABORT, 'TEST_POLICY_SCOPE_EPOCH_ABORT'); END",
      );
      return {
        auditCount: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_directory_audit_events").one().count),
        epoch: Number(sql.exec("SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
          tenantId, "project-rollback", principalId, "project.read").one().epoch),
      };
    });

    const revokeTarget = {
      principalId, expectedVersion: 1,
      transitionId: "tenant-epoch-rollback-transition-000001",
    };
    await expect(adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(keySet, "beginMembershipRevocation", tenantId, null, now + 2_000, revokeTarget),
      tenantId, ...revokeTarget, now: now + 2_000,
    })).rejects.toThrow();

    await expect(adapters.membershipStore.getActiveMembership({
      principalId, tenantId,
    })).resolves.toMatchObject({ status: "active", version: 1 });

    const after = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        auditCount: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_directory_audit_events").one().count),
        epoch: Number(sql.exec("SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
          tenantId, "project-rollback", principalId, "project.read").one().epoch),
        policyStatus: sql.exec(
          "SELECT status FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
          tenantId, "project-rollback", principalId, "project.read",
        ).one().status,
      };
    });
    expect(after).toEqual({
      auditCount: before.auditCount,
      epoch: before.epoch,
      policyStatus: "active",
    });
  });

  it("rejects authorization when the resolved tenant context becomes stale", async () => {
    const tenantId = "tenant-stale-context";
    const principalId = "principal-stale-context";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "a".repeat(64) });
    const now = 1_800_130_000_000;
    await configureDirectory(tenantId, keySet);

    const membershipV1 = {
      principalId, membershipId: "membership-stale", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, membershipV1),
      tenantId, ...membershipV1, now,
    });
    const resourceDigest = await sha256("null");
    const policy = {
      projectId: "project-stale", principalId, action: "project.read",
      resourceDigest, effect: "allow", policyVersion: "stale-context-v1",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, "project-stale", now + 1_000, policy),
      tenantId, ...policy, now: now + 1_000,
    });

    const principal = await resolvePrincipal({
      credential: "stale-context-session",
      authenticator: { async authenticate() { return { authenticated: true, principalId, type: "human" }; } },
    });
    const staleContext = await resolveTenantContext({
      principal, tenantSelector: tenantId, membershipStore: adapters.membershipStore,
    });
    const membershipV2 = {
      principalId, membershipId: "membership-stale", role: "tenant-operator",
      status: "active", expectedVersion: 1,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now + 2_000, membershipV2),
      tenantId, ...membershipV2, now: now + 2_000,
    });

    await expect(authorizeProjectAction({
      principal,
      tenantContext: staleContext,
      projectSelector: "project-stale",
      action: "project.read",
      authorizationStore: adapters.authorizationStore,
    })).rejects.toMatchObject({ code: "TENANT_MEMBERSHIP_STALE" });
  });

  it("rejects membership records without a positive numeric version", async () => {
    const principal = await resolvePrincipal({
      credential: "invalid-version-session",
      authenticator: {
        async authenticate() {
          return { authenticated: true, principalId: "principal-invalid-version", type: "human" };
        },
      },
    });
    await expect(resolveTenantContext({
      principal,
      tenantSelector: "tenant-invalid-version",
      membershipStore: {
        async getActiveMembership() {
          return {
            principalId: "principal-invalid-version",
            tenantId: "tenant-invalid-version",
            membershipId: "membership-invalid-version",
            role: "tenant-member",
            status: "active",
          };
        },
      },
    })).rejects.toMatchObject({ code: "TENANT_MEMBERSHIP_REQUIRED" });
  });

  it("replays the v1-to-v2 epoch backfill and v3 reservation migration", async () => {
    const tenantId = "tenant-epoch-migration";
    const principalId = "principal-epoch-migration";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "b".repeat(64) });
    const now = 1_800_140_000_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId, membershipId: "membership-migration", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, membership),
      tenantId, ...membership, now,
    });

    const resourceDigest = await sha256("migration-resource");
    const policy = {
      projectId: "project-migration", principalId, action: "project.read",
      resourceDigest, effect: "allow", policyVersion: "migration-v1",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, "project-migration", now + 1_000, policy),
      tenantId, ...policy, now: now + 1_000,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_insert_guard");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_update");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_delete");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_no_replace");
      sql.exec("DROP TRIGGER IF EXISTS tenant_directory_registry_admission_reservations_outbox_fence");
      sql.exec("DROP TABLE IF EXISTS tenant_directory_registry_admission_reservations");
      rewindRegistryTerminalAckV21(sql);
      rewindRegistryScopeLifecycleV20(sql);
      sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (17, 18, 19)");
      sql.exec("DROP TABLE tenant_directory_registry_operation_claim_events");
      instance.ctx.storage.sql.exec("DROP TRIGGER tenant_directory_registry_operation_outbox_update_guard");
      instance.ctx.storage.sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_request_unique");
      instance.ctx.storage.sql.exec("DROP INDEX IF EXISTS tenant_directory_registry_outbox_claim_jti_unique");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version IN (15, 16, 18, 19)");
      instance.ctx.storage.sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_principal");
      instance.ctx.storage.sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_request_id");
      instance.ctx.storage.sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_request_digest");
      instance.ctx.storage.sql.exec("ALTER TABLE tenant_directory_registry_operation_outbox DROP COLUMN claim_assertion_jti");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=14");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_lease_renewal_reservations");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_execution_start_reservations");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_execution_signing_keys");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_execution_key_rotations");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_execution_key_rewrap_operations");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_emergency_key_replacements");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_membership_revocation_finalizations");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_membership_revocation_intents");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_directory_membership_authorization_epochs");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=13");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=12");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=11");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=10");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=9");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=8");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=7");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=6");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=5");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=4");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=3");
      instance.ctx.storage.sql.exec("DROP TABLE tenant_policy_scope_epochs");
      instance.ctx.storage.sql.exec("DELETE FROM tenant_directory_schema_migrations WHERE version=2");
      instance.ensureSchema();
    });

    const state = await runInDurableObject(stub, instance => ({
      ping: instance.ping(),
      epoch: Number(instance.ctx.storage.sql.exec(
        "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, "project-migration", principalId, "project.read",
      ).one().epoch),
    }));
    expect(state.ping).toMatchObject({ ok: true, schemaVersion: 20, membershipRevocationIntegrity: true, membershipRevocationFinalizationIntegrity: true, leaseRenewalReservationIntegrity: true, registryScopeLockLifecycleIntegrity: true });
    expect(state.epoch).toBe(1);

    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "UPDATE tenant_policy_scope_epochs SET epoch=7 WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, "project-migration", principalId, "project.read",
      );
      instance.ensureSchema();
    });
    const preservedEpoch = await runInDurableObject(stub, instance => Number(instance.ctx.storage.sql.exec(
      "SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
      tenantId, "project-migration", principalId, "project.read",
    ).one().epoch));
    expect(preservedEpoch).toBe(7);

    const decision = await adapters.authorizationStore.authorizeProjectAction({
      principalId, tenantId, projectId: "project-migration", action: "project.read",
      resource: { migration: true }, resourceDigest,
      expectedMembershipVersion: 1,
    });
    expect(decision).toMatchObject({
      effect: "allow",
      membershipVersion: 1,
      policyScopeEpoch: 7,
      policyRuleVersion: 1,
    });
  });

  it("fails closed when a schema-v5 directory has lost its policy epoch table", async () => {
    const tenantId = "tenant-epoch-schema-corruption";
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      expect(instance.ping()).toMatchObject({ ok: true, schemaVersion: 20, membershipRevocationIntegrity: true, membershipRevocationFinalizationIntegrity: true });
      instance.ctx.storage.sql.exec("DROP TABLE tenant_policy_scope_epochs");
    });
    await expect(runInDurableObject(stub, instance => instance.ensureSchema()))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCHEMA_CORRUPT" });
  });
  it("fails closed when a schema-v5 policy scope has lost its epoch row", async () => {
    const tenantId = "tenant-epoch-row-corruption";
    const principalId = "principal-epoch-row-corruption";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = 1_800_150_000_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId, membershipId: "membership-epoch-row", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, membership),
      tenantId, ...membership, now,
    });
    const resourceDigest = await sha256("epoch-row-corruption");
    const policy = {
      projectId: "project-epoch-row", principalId, action: "project.read",
      resourceDigest, effect: "allow", policyVersion: "epoch-row-v1",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, "project-epoch-row", now + 1_000, policy),
      tenantId, ...policy, now: now + 1_000,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      instance.ctx.storage.sql.exec(
        "DELETE FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?",
        tenantId, "project-epoch-row", principalId, "project.read",
      );
    });
    await expect(runInDurableObject(stub, instance => instance.authorizeProjectAction({
      principalId, tenantId, projectId: "project-epoch-row", action: "project.read",
      resource: { test: true }, resourceDigest, expectedMembershipVersion: 1,
    }))).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCHEMA_CORRUPT" });
  });



  it("fails closed at safe-integer version exhaustion without partial authorization writes", async () => {
    const tenantId = "tenant-version-exhaustion";
    const principalId = "principal-version-exhaustion";
    const projectId = "project-version-exhaustion";
    const action = "project.read";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "7".repeat(64) });
    const now = 1_800_200_000_000;
    await configureDirectory(tenantId, keySet);

    const membershipTarget = {
      principalId,
      membershipId: "membership-version-exhaustion",
      role: "tenant-member",
      status: "active",
      expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, membershipTarget),
      tenantId, ...membershipTarget, now,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "UPDATE tenant_memberships SET version=? WHERE tenant_id=? AND principal_id=?",
      Number.MAX_SAFE_INTEGER, tenantId, principalId,
    ));
    const membershipAuditBefore = await runInDurableObject(stub, instance => Number(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_audit_events WHERE tenant_id=?", tenantId,
    ).one().count));
    const exhaustedMembershipTarget = { ...membershipTarget, expectedVersion: Number.MAX_SAFE_INTEGER };
    await expect(adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now + 1, exhaustedMembershipTarget),
      tenantId, ...exhaustedMembershipTarget, now: now + 1,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_VERSION_EXHAUSTED" });
    await expect(adapters.membershipStore.getActiveMembership({ principalId, tenantId }))
      .resolves.toMatchObject({ version: Number.MAX_SAFE_INTEGER, status: "active" });
    await expect(runInDurableObject(stub, instance => Number(instance.ctx.storage.sql.exec(
      "SELECT COUNT(*) AS count FROM tenant_directory_audit_events WHERE tenant_id=?", tenantId,
    ).one().count))).resolves.toBe(membershipAuditBefore);

    await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "UPDATE tenant_memberships SET version=1 WHERE tenant_id=? AND principal_id=?", tenantId, principalId,
    ));
    const resourceDigest = await sha256("version-exhaustion-resource");
    const policyTarget = {
      projectId, principalId, action, resourceDigest, effect: "allow",
      policyVersion: "version-exhaustion-v1", status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, projectId, now + 2, policyTarget),
      tenantId, ...policyTarget, now: now + 2,
    });
    await runInDurableObject(stub, instance => instance.ctx.storage.sql.exec(
      "UPDATE tenant_project_policy_rules SET version=? WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND resource_digest=?",
      Number.MAX_SAFE_INTEGER, tenantId, projectId, principalId, action, resourceDigest,
    ));

    const exhaustedPolicyTarget = { ...policyTarget, expectedVersion: Number.MAX_SAFE_INTEGER };
    await expect(adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(keySet, "upsertProjectPolicy", tenantId, projectId, now + 3, exhaustedPolicyTarget),
      tenantId, ...exhaustedPolicyTarget, now: now + 3,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_VERSION_EXHAUSTED" });

    const beforeRevocation = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        auditCount: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_directory_audit_events WHERE tenant_id=?", tenantId).one().count),
        epoch: Number(sql.exec("SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?", tenantId, projectId, principalId, action).one().epoch),
      };
    });
    const revokeTarget = {
      principalId, expectedVersion: 1,
      transitionId: "tenant-version-exhausted-transition-000001",
    };
    await expect(adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(keySet, "beginMembershipRevocation", tenantId, null, now + 4, revokeTarget),
      tenantId, ...revokeTarget, now: now + 4,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_VERSION_EXHAUSTED" });

    const afterRevocation = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        membership: sql.exec("SELECT status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?", tenantId, principalId).one(),
        policy: sql.exec("SELECT status, version FROM tenant_project_policy_rules WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=? AND resource_digest=?", tenantId, projectId, principalId, action, resourceDigest).one(),
        auditCount: Number(sql.exec("SELECT COUNT(*) AS count FROM tenant_directory_audit_events WHERE tenant_id=?", tenantId).one().count),
        epoch: Number(sql.exec("SELECT epoch FROM tenant_policy_scope_epochs WHERE tenant_id=? AND project_id=? AND principal_id=? AND action=?", tenantId, projectId, principalId, action).one().epoch),
      };
    });
    expect(afterRevocation).toEqual({
      membership: { status: "active", version: 1 },
      policy: { status: "active", version: Number.MAX_SAFE_INTEGER },
      auditCount: beforeRevocation.auditCount,
      epoch: beforeRevocation.epoch,
    });
  });


  it("records an idempotent revocation intent and suspends the membership pending the Ledger fence", async () => {
    const tenantId = "tenant-revocation-intent";
    const principalId = "principal-revocation-intent";
    const membershipId = "membership-revocation-intent";
    const transitionId = "revocation-intent-transition-000001";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = 1_800_150_000_000;
    await configureDirectory(tenantId, keySet);
    await configureTransitionSigner(tenantId);
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, {
        principalId, membershipId, role: "tenant-member", status: "active", expectedVersion: 0,
      }),
      tenantId, principalId, membershipId, role: "tenant-member",
      status: "active", expectedVersion: 0, now,
    });

    const target = { principalId, expectedVersion: 1, transitionId };
    const input = {
      assertion: await adminAssertion(keySet, "beginMembershipRevocation", tenantId, null, now + 1, target),
      tenantId, ...target, now: now + 1,
    };
    const first = await adapters.provisioningStore.beginMembershipRevocation(input);
    expect(first).toMatchObject({
      pending: true,
      replay: false,
      tenantId,
      principalId,
      membershipId,
      previousMembershipVersion: 1,
      nextMembershipVersion: 2,
      previousAuthorizationEpoch: 0,
      nextAuthorizationEpoch: 1,
      transitionId,
    });
    await expect(adapters.membershipStore.getActiveMembership({
      tenantId, principalId,
    })).resolves.toBeNull();

    const replay = await adapters.provisioningStore.beginMembershipRevocation(input);
    expect(replay).toMatchObject({ pending: true, replay: true, transitionId });
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const persisted = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        membership: sql.exec(
          "SELECT status, version FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
          tenantId, principalId,
        ).one(),
        epoch: sql.exec(
          "SELECT authorization_epoch FROM tenant_directory_membership_authorization_epochs WHERE tenant_id=? AND membership_id=?",
          tenantId, membershipId,
        ).one(),
        intentCount: sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_directory_membership_revocation_intents WHERE transition_id=?",
          transitionId,
        ).one().count,
      };
    });
    expect(persisted).toEqual({
      membership: { status: "suspended", version: 2 },
      epoch: { authorization_epoch: 1 },
      intentCount: 1,
    });
  });

  it("rejects legacy direct revocation until the Ledger fence protocol is completed", async () => {
    const tenantId = "tenant-direct-revocation-blocked";
    const principalId = "principal-direct-revocation-blocked";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "e".repeat(64) });
    const now = 1_800_151_000_000;
    await configureDirectory(tenantId, keySet);
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(keySet, "upsertMembership", tenantId, null, now, {
        principalId, membershipId: "membership-direct-revocation-blocked",
        role: "tenant-member", status: "active", expectedVersion: 0,
      }),
      tenantId, principalId, membershipId: "membership-direct-revocation-blocked",
      role: "tenant-member", status: "active", expectedVersion: 0, now,
    });
    await expect(adapters.provisioningStore.revokeMembership({
      assertion: await adminAssertion(keySet, "revokeMembership", tenantId, null, now + 1, {
        principalId, expectedVersion: 1,
      }),
      tenantId, principalId, expectedVersion: 1, now: now + 1,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_REVOCATION_FENCE_REQUIRED" });
    await expect(adapters.membershipStore.getActiveMembership({
      tenantId, principalId,
    })).resolves.toMatchObject({ status: "active", version: 1 });
  });

  it("returns a verifiable Ed25519 transition assertion and preserves transition identity on replay", async () => {
    const tenantId = "tenant-revocation-signed-transition";
    const principalId = "principal-revocation-signed-transition";
    const transitionId = "transition-signed-revocation-000001";
    const adapters = adaptersFor(tenantId);
    const adminKeySet = JSON.stringify({ test: "f".repeat(64) });
    const now = Date.now();
    await configureDirectory(tenantId, adminKeySet);

    const { registry } = await configureTransitionSigner(tenantId, "tenant-transition-test-key");

    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(adminKeySet, "upsertMembership", tenantId, null, now, {
        principalId, membershipId: "membership-signed-transition", role: "tenant-member",
        status: "active", expectedVersion: 0,
      }),
      tenantId, principalId, membershipId: "membership-signed-transition",
      role: "tenant-member", status: "active", expectedVersion: 0, now,
    });

    const target = { principalId, expectedVersion: 1, transitionId };
    const first = await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(adminKeySet, "beginMembershipRevocation", tenantId, null, now + 1, target),
      tenantId, ...target, now: now + 1,
    });
    expect(first.transitionAssertion).toEqual(expect.stringMatching(/^t1\.tenant-transition-test-key\./));
    const { verifyMembershipRevocationTransition } = await import("../orchestrator-authorization-transition.js");
    const verifiedFirst = await verifyMembershipRevocationTransition(registry, first.transitionAssertion, Date.now());
    expect(verifiedFirst).toMatchObject({
      tenantId,
      principalId,
      membershipId: "membership-signed-transition",
      transitionId,
      previousMembershipVersion: 1,
      nextMembershipVersion: 2,
      previousAuthorizationEpoch: 0,
      nextAuthorizationEpoch: 1,
    });

    const replay = await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(adminKeySet, "beginMembershipRevocation", tenantId, null, now + 2, target),
      tenantId, ...target, now: now + 2,
    });
    const verifiedReplay = await verifyMembershipRevocationTransition(registry, replay.transitionAssertion, Date.now());
    expect(replay).toMatchObject({ pending: true, replay: true, transitionId });
    expect(verifiedReplay).toMatchObject({
      tenantId,
      principalId,
      membershipId: "membership-signed-transition",
      transitionId,
      previousMembershipVersion: 1,
      nextMembershipVersion: 2,
      previousAuthorizationEpoch: 0,
      nextAuthorizationEpoch: 1,
    });
  });


  it("finalizes membership only from the immutable Ledger receipt and replays idempotently", async () => {
    const tenantId = "tenant-revocation-finalization";
    const principalId = "principal-revocation-finalization";
    const membershipId = "membership-revocation-finalization";
    const transitionId = "transition-revocation-finalization-000001";
    const adminKeySet = JSON.stringify({ test: "a".repeat(64) });
    const fixture = await prepareRevocationFixture(tenantId, adminKeySet, "tenant-finalization-test-key");
    const { adapters, ledger, now } = fixture;
    await provisionRevocationMembership(fixture, principalId, membershipId, now);
    const begun = await beginRevocation(fixture, principalId, transitionId, now + 1);
    const beforeFence = await adapters.provisioningStore.finalizeMembershipRevocation({ tenantId, transitionId });
    expect(beforeFence).toMatchObject({ finalized: false, pending: true, reason: "LEDGER_RECEIPT_NOT_FOUND" });
    await expect(adapters.membershipStore.getActiveMembership({ tenantId, principalId })).resolves.toBeNull();

    const applied = await runInDurableObject(ledger, async instance => {
      const runtimeProofs = await configureMembershipRevocationRuntimeProofs(instance);
      const nowMs = Date.now();
      return instance.applyMembershipRevocationFence({
        transitionAssertion: begun.transitionAssertion,
        expectedTenantId: tenantId,
        expectedTransitionId: transitionId,
        ...(await runtimeProofs(tenantId, transitionId, nowMs)),
        now: nowMs,
      });
    });
    expect(applied).toMatchObject({ applied: true, replay: false, transitionId });
    const receiptLookup = await runInDurableObject(ledger, instance =>
      instance.getMembershipRevocationReceipt({ transitionId }),
    );
    expect(receiptLookup).toMatchObject({
      found: true,
      receipt: {
        transitionId,
        tenantId,
        membershipId,
        principalId,
        previousMembershipVersion: 1,
        membershipVersion: 2,
        previousAuthorizationEpoch: 0,
        authorizationEpoch: 1,
        receiptId: applied.receipt.receiptId,
        payloadDigest: applied.receipt.payloadDigest,
      },
    });

    const finalized = await adapters.provisioningStore.finalizeMembershipRevocation({ tenantId, transitionId });
    expect(finalized).toMatchObject({
      finalized: true,
      replay: false,
      transitionId,
      receiptId: applied.receipt.receiptId,
      membershipVersion: 2,
      authorizationEpoch: 1,
    });
    const replay = await adapters.provisioningStore.finalizeMembershipRevocation({ tenantId, transitionId });
    expect(replay).toMatchObject({ finalized: true, replay: true, transitionId, receiptId: applied.receipt.receiptId });

    const beginReplay = await beginRevocation(fixture, principalId, transitionId, now + 2);
    expect(beginReplay).toMatchObject({
      pending: false,
      finalized: true,
      replay: true,
      transitionId,
      membershipVersion: 2,
      authorizationEpoch: 1,
      receiptId: applied.receipt.receiptId,
    });

    await expect(adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(adminKeySet, "upsertMembership", tenantId, null, now + 3, {
        principalId, membershipId, role: "tenant-member", status: "active", expectedVersion: 2,
      }),
      tenantId, principalId, membershipId, role: "tenant-member",
      status: "active", expectedVersion: 2, now: now + 3,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_MEMBERSHIP_REVOKED" });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const state = await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      return {
        membership: sql.exec(
          "SELECT status,version,revoked_at FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
          tenantId, principalId,
        ).one(),
        finalizationCount: sql.exec(
          "SELECT COUNT(*) AS count FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
          transitionId,
        ).one().count,
      };
    });
    expect(state.membership).toMatchObject({ status: "revoked", version: 2, revoked_at: applied.receipt.committedAt });
    expect(state.finalizationCount).toBe(1);
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(() => sql.exec(
        "UPDATE tenant_directory_membership_revocation_finalizations SET receipt_id='forged' WHERE transition_id=?",
        transitionId,
      )).toThrow();
      expect(() => sql.exec(
        "DELETE FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
        transitionId,
      )).toThrow();
      expect(() => sql.exec(
        "INSERT OR REPLACE INTO tenant_directory_membership_revocation_finalizations " +
          "SELECT * FROM tenant_directory_membership_revocation_finalizations WHERE transition_id=?",
        transitionId,
      )).toThrow();
    });
  });

  it("fails closed when v11 finalization storage or an integrity guard is missing", async () => {
    const cases = [
      { tenantId: "tenant-v11-missing-finalization-table", object: "table", name: "tenant_directory_membership_revocation_finalizations" },
      { tenantId: "tenant-v11-missing-finalization-guard", object: "trigger", name: "tenant_directory_membership_revocation_finalizations_no_update" },
    ];
    for (const testCase of cases) {
      const keySet = JSON.stringify({ test: "e".repeat(64) });
      await configureDirectory(testCase.tenantId, keySet);
      const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(testCase.tenantId));
      await runInDurableObject(stub, instance => {
        instance.ctx.storage.sql.exec(`DROP ${testCase.object.toUpperCase()} ${testCase.name}`);
        expect(() => instance.ensureSchema()).toThrow(expect.objectContaining({
          code: "TENANT_DIRECTORY_SCHEMA_CORRUPT",
        }));
      });
    }
  });

  it("recovers a crash after the Ledger commit and leaves a pre-commit intent pending", async () => {
    const tenantId = "tenant-revocation-crash-recovery";
    const principalId = "principal-revocation-crash-recovery";
    const membershipId = "membership-revocation-crash-recovery";
    const transitionId = "transition-revocation-crash-recovery-000001";
    const adminKeySet = JSON.stringify({ test: "b".repeat(64) });
    const fixture = await prepareRevocationFixture(tenantId, adminKeySet, "tenant-crash-recovery-test-key");
    const { adapters, ledger, now } = fixture;
    await provisionRevocationMembership(fixture, principalId, membershipId, now);
    const begun = await beginRevocation(fixture, principalId, transitionId, now + 1);
    await runInDurableObject(ledger, async instance => {
      const runtimeProofs = await configureMembershipRevocationRuntimeProofs(instance);
      const nowMs = Date.now();
      return instance.applyMembershipRevocationFence({
        transitionAssertion: begun.transitionAssertion,
        expectedTenantId: tenantId,
        expectedTransitionId: transitionId,
        ...(await runtimeProofs(tenantId, transitionId, nowMs)),
        now: nowMs,
      });
    });

    const recovered = await adapters.provisioningStore.reconcileMembershipRevocations({ tenantId, limit: 10 });
    expect(recovered).toMatchObject({ examined: 1, finalized: 1, pending: 0, failed: 0 });
    await expect(adapters.membershipStore.getActiveMembership({ tenantId, principalId })).resolves.toBeNull();

    const secondPrincipal = "principal-revocation-precommit";
    const secondMembership = "membership-revocation-precommit";
    const secondTransition = "transition-revocation-precommit-000001";
    await adapters.provisioningStore.upsertMembership({
      assertion: await adminAssertion(adminKeySet, "upsertMembership", tenantId, null, now + 10, {
        principalId: secondPrincipal, membershipId: secondMembership,
        role: "tenant-member", status: "active", expectedVersion: 0,
      }),
      tenantId, principalId: secondPrincipal, membershipId: secondMembership,
      role: "tenant-member", status: "active", expectedVersion: 0, now: now + 10,
    });
    await adapters.provisioningStore.beginMembershipRevocation({
      assertion: await adminAssertion(adminKeySet, "beginMembershipRevocation", tenantId, null, now + 11, {
        principalId: secondPrincipal, expectedVersion: 1, transitionId: secondTransition,
      }),
      tenantId, principalId: secondPrincipal, expectedVersion: 1,
      transitionId: secondTransition, now: now + 11,
    });
    const waiting = await adapters.provisioningStore.reconcileMembershipRevocations({ tenantId, limit: 10 });
    expect(waiting).toMatchObject({ examined: 1, finalized: 0, pending: 1, failed: 0 });
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      expect(instance.ctx.storage.sql.exec(
        "SELECT status FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, secondPrincipal,
      ).one().status).toBe("suspended");
    });
  });


  it("pages past a stuck oldest intent so a newer committed receipt can finalize", async () => {
    const tenantId = "tenant-revocation-keyset-pagination";
    const adminKeySet = JSON.stringify({ test: "c".repeat(64) });
    const fixture = await prepareRevocationFixture(tenantId, adminKeySet, "td-reconcile-page-key");
    const { adapters, ledger, now: baseNow } = fixture;

    const createPending = async ({ principalId, membershipId, transitionId, now }) => {
      await provisionRevocationMembership(fixture, principalId, membershipId, now);
      return beginRevocation(fixture, principalId, transitionId, now + 1);
    };

    await createPending({
      principalId: "principal-reconcile-stuck",
      membershipId: "membership-reconcile-stuck",
      transitionId: "transition-reconcile-a-stuck",
      now: baseNow,
    });
    const committed = await createPending({
      principalId: "principal-reconcile-committed",
      membershipId: "membership-reconcile-committed",
      transitionId: "transition-reconcile-b-committed",
      now: baseNow + 10,
    });
    await runInDurableObject(ledger, async instance => {
      const runtimeProofs = await configureMembershipRevocationRuntimeProofs(instance);
      const nowMs = Date.now();
      return instance.applyMembershipRevocationFence({
        transitionAssertion: committed.transitionAssertion,
        expectedTenantId: tenantId,
        expectedTransitionId: "transition-reconcile-b-committed",
        ...(await runtimeProofs(tenantId, "transition-reconcile-b-committed", nowMs)),
        now: nowMs,
      });
    });

    const firstPage = await adapters.provisioningStore.reconcileMembershipRevocations({
      tenantId,
      limit: 1,
    });
    expect(firstPage).toMatchObject({
      examined: 1,
      finalized: 0,
      pending: 1,
      failed: 0,
      hasMore: true,
      nextCursor: { transitionId: "transition-reconcile-a-stuck" },
    });

    const secondPage = await adapters.provisioningStore.reconcileMembershipRevocations({
      tenantId,
      limit: 1,
      after: firstPage.nextCursor,
    });
    expect(secondPage).toMatchObject({
      examined: 1,
      finalized: 1,
      pending: 0,
      failed: 0,
      hasMore: false,
      nextCursor: null,
      results: [{ transitionId: "transition-reconcile-b-committed", status: "FINALIZED" }],
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      const sql = instance.ctx.storage.sql;
      expect(sql.exec(
        "SELECT status FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, "principal-reconcile-stuck",
      ).one().status).toBe("suspended");
      expect(sql.exec(
        "SELECT status FROM tenant_memberships WHERE tenant_id=? AND principal_id=?",
        tenantId, "principal-reconcile-committed",
      ).one().status).toBe("revoked");
    });
  });

});