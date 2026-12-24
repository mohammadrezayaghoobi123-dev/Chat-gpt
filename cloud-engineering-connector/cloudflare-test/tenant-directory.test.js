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
import {
  admissionTextDigest,
  decodeTaskAdmissionGrantClaims,
  taskAdmissionDigest,
  taskAdmissionGrantDigest,
  verifyTaskAdmissionGrant,
} from "../orchestrator-admission.js";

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



const ADMISSION_NOW = Date.now();
const OIDC_PRINCIPAL_ID = "oidc:v1:" + "c".repeat(64);
const admissionKeyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const admissionPrivateKeys = JSON.stringify({
  test: await crypto.subtle.exportKey("jwk", admissionKeyPair.privateKey),
});
const admissionPublicKeys = JSON.stringify({
  test: await crypto.subtle.exportKey("jwk", admissionKeyPair.publicKey),
});

async function configureAdmissionSigner(selectedTenantId, activeKid = "test", privateKeySet = admissionPrivateKeys) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(selectedTenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS = privateKeySet;
    instance.env.TENANT_DIRECTORY_ADMISSION_ACTIVE_KID = activeKid;
  });
}

function makeAdmissionTask(taskId, tenantId, projectId, now = ADMISSION_NOW) {
  return {
    taskId,
    tenantId,
    projectId,
    state: "SCHEDULED",
    version: 1,
    createdAt: now,
    updatedAt: now,
    executorId: "worker-admission-issuer-test",
    agentRound: 0,
  };
}

async function provisionAdmissionFixture(selectedTenantId, {
  status = "active",
  allow = true,
  configureSigner = true,
  activeKid = "test",
} = {}) {
  const adapters = adaptersFor(selectedTenantId);
  const adminKeys = JSON.stringify({ test: "c".repeat(64) });
  await configureDirectory(selectedTenantId, adminKeys);
  await adapters.provisioningStore.upsertMembership({
    assertion: await adminAssertion(adminKeys, "upsertMembership", selectedTenantId, null, ADMISSION_NOW, {
      principalId: OIDC_PRINCIPAL_ID,
      membershipId: "membership-admission-human",
      role: "tenant-member",
      status,
      expectedVersion: 0,
    }),
    tenantId: selectedTenantId,
    principalId: OIDC_PRINCIPAL_ID,
    membershipId: "membership-admission-human",
    role: "tenant-member",
    status,
    expectedVersion: 0,
    now: ADMISSION_NOW,
  });
  let policy = null;
  if (allow) {
    policy = await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await adminAssertion(adminKeys, "upsertProjectPolicy", selectedTenantId, "project-admission", ADMISSION_NOW + 1, {
        projectId: "project-admission",
        principalId: OIDC_PRINCIPAL_ID,
        action: "task.create",
        resourceDigest: "*",
        effect: "allow",
        policyVersion: "task-admission-policy-v1",
        status: "active",
        expectedVersion: 0,
      }),
      tenantId: selectedTenantId,
      projectId: "project-admission",
      principalId: OIDC_PRINCIPAL_ID,
      action: "task.create",
      resourceDigest: "*",
      effect: "allow",
      policyVersion: "task-admission-policy-v1",
      status: "active",
      expectedVersion: 0,
      now: ADMISSION_NOW + 1,
    });
  }
  if (configureSigner) {
    await configureAdmissionSigner(selectedTenantId, activeKid);
  } else {
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(selectedTenantId));
    await runInDurableObject(stub, instance => {
      instance.env.TENANT_DIRECTORY_ADMISSION_SIGNING_PRIVATE_KEYS = undefined;
      instance.env.TENANT_DIRECTORY_ADMISSION_ACTIVE_KID = undefined;
    });
  }
  return { adapters, policy };
}

async function issueAdmissionGrant(adapters, selectedTenantId, overrides = {}) {
  const task = overrides.task ?? makeAdmissionTask("task-admission-issuer-01", selectedTenantId, "project-admission");
  return adapters.admissionGrantStore.issueTaskAdmissionGrant({
    tenantId: selectedTenantId,
    principalId: OIDC_PRINCIPAL_ID,
    task,
    idempotencyKey: "idempotency-admission-issuer-01",
    inputHash: "a".repeat(64),
    expectedMembershipVersion: 1,
    ...overrides,
  });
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
      policyRuleResourceDigest: resourceDigest,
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
      expectedMembershipVersion: 3,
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
      // The constructor has initialized the current v2 schema. Rewind only this
      // isolated test DO to the persisted v1 shape to model an upgrade from legacy data.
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
      schema: { ok: true, schemaVersion: 2 },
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
      schema: { ok: true, schemaVersion: 2 },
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
      policyRuleResourceDigest: exactDigest,
    });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await expect(stub.ping()).resolves.toMatchObject({ ok: true, schemaVersion: 2 });
  });

  it("advances each distinct policy scope once when membership is revoked", async () => {
    const tenantId = "tenant-epoch-revoke";
    const principalId = "principal-epoch-revoke";
    const unaffectedPrincipalId = "principal-epoch-unaffected";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "f".repeat(64) });
    const now = 1_800_110_000_000;
    await configureDirectory(tenantId, keySet);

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

    const revokeTarget = { principalId, expectedVersion: 1 };
    await adapters.provisioningStore.revokeMembership({
      assertion: await adminAssertion(keySet, "revokeMembership", tenantId, null, policyClock, revokeTarget),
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
          "SELECT details_json FROM tenant_directory_audit_events WHERE tenant_id=? AND operation='revokeMembership' ORDER BY sequence DESC LIMIT 1",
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

    const revokeTarget = { principalId, expectedVersion: 1 };
    await expect(adapters.provisioningStore.revokeMembership({
      assertion: await adminAssertion(keySet, "revokeMembership", tenantId, null, now + 2_000, revokeTarget),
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

  it("backfills a baseline scope epoch for policy rows present before schema v2", async () => {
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
    expect(state.ping).toEqual({ ok: true, schemaVersion: 2 });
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

  it("fails closed when a schema-v2 directory has lost its policy epoch table", async () => {
    const tenantId = "tenant-epoch-schema-corruption";
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      expect(instance.ping()).toEqual({ ok: true, schemaVersion: 2 });
      instance.ctx.storage.sql.exec("DROP TABLE tenant_policy_scope_epochs");
    });
    await expect(runInDurableObject(stub, instance => instance.ensureSchema()))
      .rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCHEMA_CORRUPT" });
  });
  it("fails closed when a schema-v2 policy scope has lost its epoch row", async () => {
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
    const revokeTarget = { principalId, expectedVersion: 1 };
    await expect(adapters.provisioningStore.revokeMembership({
      assertion: await adminAssertion(keySet, "revokeMembership", tenantId, null, now + 4, revokeTarget),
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


  it("issues a short-lived Ed25519 Grant from the verified human Principal and current task.create policy", async () => {
    const tenantId = "tenant-admission-issuer-allow";
    const { adapters, policy } = await provisionAdmissionFixture(tenantId);
    const task = makeAdmissionTask("task-admission-issuer-allow", tenantId, "project-admission");
    const idempotencyKey = "idempotency-admission-issuer-allow";
    const inputHash = "a".repeat(64);
    const result = await issueAdmissionGrant(adapters, tenantId, { task, idempotencyKey, inputHash });
    const decoded = decodeTaskAdmissionGrantClaims(result.grant);
    const claims = decoded.claims;
    const taskDigest = await taskAdmissionDigest(task);
    const idempotencyKeyDigest = await admissionTextDigest(idempotencyKey);
    expect(claims).toMatchObject({
      iss: "tenant-directory",
      aud: "orchestrator-ledger",
      sub: OIDC_PRINCIPAL_ID,
      tenantId,
      projectId: "project-admission",
      taskId: task.taskId,
      taskDigest,
      idempotencyKeyDigest,
      inputHash,
      membershipId: "membership-admission-human",
      membershipVersion: 1,
      policyScopeEpoch: 1,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "*",
      policyDecisionId: policy.decisionId,
      admissionId: result.admissionId,
    });
    expect(claims.iat).toBeGreaterThanOrEqual(Math.floor(ADMISSION_NOW / 1000));
    expect(claims.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.jti).toMatch(/^jti-[a-f0-9]{32}$/);
    expect(decoded.keyId).toBe("test");
    expect(result.keyId).toBe("test");
    expect(result.expiresAt).toBe(claims.exp);

    await expect(verifyTaskAdmissionGrant(admissionPublicKeys, result.grant, {
      principalId: OIDC_PRINCIPAL_ID,
      tenantId,
      projectId: "project-admission",
      taskId: task.taskId,
      taskDigest,
      idempotencyKeyDigest,
      inputHash,
      membershipId: "membership-admission-human",
      membershipVersion: 1,
      policyScopeEpoch: 1,
      policyRuleVersion: 1,
      policyRuleResourceDigest: "*",
      policyDecisionId: policy.decisionId,
      admissionId: result.admissionId,
      jti: claims.jti,
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      nowMs: Date.now(),
    })).resolves.toMatchObject({ sub: OIDC_PRINCIPAL_ID, taskDigest });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      const events = instance.ctx.storage.sql.exec(
        "SELECT operation, actor_id, target_digest, details_json FROM tenant_directory_audit_events WHERE operation='issueTaskAdmissionGrant' ORDER BY sequence",
      ).toArray();
      expect(events).toHaveLength(1);
      expect(events[0].actor_id).toBe(OIDC_PRINCIPAL_ID);
      const details = JSON.parse(events[0].details_json);
      expect(details.grantDigest).toBe(events[0].target_digest);
      expect(details.admissionId).toBe(result.admissionId);
      expect(details.jti).toBe(claims.jti);
      expect(JSON.stringify(events)).not.toContain(result.grant);
      expect(JSON.stringify(events)).not.toContain(admissionPrivateKeys);
      expect(instance.ctx.storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='tenant_directory_admission_grants'",
      ).toArray()).toHaveLength(0);
    });
  });

  it("generates a distinct JTI for every issued Grant and keeps both issuance audit events append-only", async () => {
    const tenantId = "tenant-admission-issuer-jti";
    const { adapters } = await provisionAdmissionFixture(tenantId);
    const first = await issueAdmissionGrant(adapters, tenantId);
    const second = await issueAdmissionGrant(adapters, tenantId);
    const firstClaims = decodeTaskAdmissionGrantClaims(first.grant).claims;
    const secondClaims = decodeTaskAdmissionGrantClaims(second.grant).claims;
    expect(firstClaims.jti).not.toBe(secondClaims.jti);
    expect(first.admissionId).not.toBe(second.admissionId);
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      const events = instance.ctx.storage.sql.exec(
        "SELECT event_id, operation FROM tenant_directory_audit_events WHERE operation='issueTaskAdmissionGrant' ORDER BY sequence",
      ).toArray();
      expect(events).toHaveLength(2);
      expect(() => instance.ctx.storage.sql.exec(
        "DELETE FROM tenant_directory_audit_events WHERE event_id=?",
        events[0].event_id,
      )).toThrow();
    });
  });

  it("fails closed when task.create policy is default deny", async () => {
    const tenantId = "tenant-admission-issuer-deny";
    const { adapters } = await provisionAdmissionFixture(tenantId, { allow: false });
    await expect(issueAdmissionGrant(adapters, tenantId)).rejects.toMatchObject({
      code: "TASK_ADMISSION_DENIED",
    });
  });

  it("fails closed when the human membership is suspended", async () => {
    const tenantId = "tenant-admission-issuer-suspended";
    const { adapters } = await provisionAdmissionFixture(tenantId, { status: "suspended" });
    await expect(issueAdmissionGrant(adapters, tenantId)).rejects.toMatchObject({
      code: "TASK_ADMISSION_DENIED",
    });
  });

  it("rejects stale membership version before issuing a Grant", async () => {
    const tenantId = "tenant-admission-issuer-stale";
    const { adapters } = await provisionAdmissionFixture(tenantId);
    await expect(issueAdmissionGrant(adapters, tenantId, { expectedMembershipVersion: 2 })).rejects.toMatchObject({
      code: "TENANT_DIRECTORY_MEMBERSHIP_VERSION_STALE",
    });
  });

  it("does not issue a human Task Admission Grant to the shared service bearer", async () => {
    const tenantId = "tenant-admission-issuer-service";
    const { adapters } = await provisionAdmissionFixture(tenantId);
    await expect(adapters.admissionGrantStore.issueTaskAdmissionGrant({
      tenantId,
      principalId: "service:shared-mcp-bearer",
      task: makeAdmissionTask("task-admission-service-rejected", tenantId, "project-admission"),
      idempotencyKey: "idempotency-service-rejected",
      inputHash: "a".repeat(64),
      expectedMembershipVersion: 1,
    })).rejects.toMatchObject({ code: "TASK_ADMISSION_HUMAN_PRINCIPAL_REQUIRED" });
  });

  it("rejects TenantDirectory scope substitution before reaching the Durable Object", async () => {
    const tenantId = "tenant-admission-issuer-scope";
    const { adapters } = await provisionAdmissionFixture(tenantId);
    await expect(adapters.admissionGrantStore.issueTaskAdmissionGrant({
      tenantId: "tenant-other",
      principalId: OIDC_PRINCIPAL_ID,
      task: makeAdmissionTask("task-admission-wrong-tenant", tenantId, "project-admission"),
      idempotencyKey: "idempotency-wrong-tenant",
      inputHash: "a".repeat(64),
      expectedMembershipVersion: 1,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
  });

  it("fails closed when TenantDirectory Admission signing keys are missing", async () => {
    const tenantId = "tenant-admission-issuer-no-key";
    const { adapters } = await provisionAdmissionFixture(tenantId, { configureSigner: false });
    await expect(issueAdmissionGrant(adapters, tenantId)).rejects.toMatchObject({
      code: "TENANT_DIRECTORY_ADMISSION_SIGNING_UNAVAILABLE",
    });
  });

  it("fails closed when the active Admission signing key ID is unknown", async () => {
    const tenantId = "tenant-admission-issuer-unknown-kid";
    const { adapters } = await provisionAdmissionFixture(tenantId, { activeKid: "missing" });
    await expect(issueAdmissionGrant(adapters, tenantId)).rejects.toMatchObject({
      code: "TENANT_DIRECTORY_ADMISSION_SIGNING_FAILED",
    });
  });

  it("rejects invalid time and input hash before Grant signing", async () => {
    const tenantId = "tenant-admission-issuer-invalid";
    const { adapters } = await provisionAdmissionFixture(tenantId);
    await expect(issueAdmissionGrant(adapters, tenantId, { now: 0 })).rejects.toMatchObject({
      code: "TENANT_DIRECTORY_CALLER_TIMESTAMP_FORBIDDEN",
    });
    await expect(issueAdmissionGrant(adapters, tenantId, { inputHash: "not-a-digest" })).rejects.toMatchObject({
      code: "INVALID_TENANT_DIRECTORY_INPUT",
    });
  });

  it("rejects a Task whose tenant differs from the selected TenantDirectory", async () => {
    const tenantId = "tenant-admission-issuer-task-scope";
    const { adapters } = await provisionAdmissionFixture(tenantId);
    await expect(issueAdmissionGrant(adapters, tenantId, {
      task: makeAdmissionTask("task-admission-wrong-scope", "tenant-other", "project-admission"),
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
  });

});