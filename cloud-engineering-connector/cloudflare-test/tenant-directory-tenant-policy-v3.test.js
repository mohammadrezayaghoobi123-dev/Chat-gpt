import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantDirectoryAdminAssertion, verifyTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
import { createTenantDirectoryAdapters } from "../identity/tenant-directory-adapter.js";

function adaptersFor(selectedTenantId) {
  return createTenantDirectoryAdapters(env.TENANT_DIRECTORY, selectedTenantId);
}

async function configureDirectory(tenantId, keySet) {
  const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
  await runInDurableObject(stub, instance => {
    instance.env.TENANT_DIRECTORY_ADMIN_ASSERTION_KEYS = keySet;
  });
}

async function adminAssertion(keySet, operation, tenantId, nowMs, target) {
  return createTenantDirectoryAdminAssertion(keySet, "test", {
    subject: "tenant-directory-provisioner",
    operation,
    tenantId,
    projectId: null,
    nowMs,
    target,
  });
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

describe("Tenant Directory tenant-level policy v3", () => {
  it("defaults to deny when tenant membership or tenant policy is absent without project scope", async () => {
    const tenantId = "tenant-v3-default-deny";
    const principalId = "principal-v3-default-deny";
    const adapters = adaptersFor(tenantId);
    const resourceDigest = await sha256('{"operation":"list","schema":"mb.resource.v1","type":"project_collection"}');
    const decision = await adapters.authorizationStore.authorizeTenantAction({
      tenantId, principalId, action: "project.list", resourceDigest,
      expectedMembershipVersion: 1,
    });
    expect(decision).toMatchObject({
      tenantId, principalId, action: "project.list", resourceDigest,
      membershipId: null, membershipVersion: null, effect: "deny",
      policyVersion: "default-deny-v1",
    });
    expect(Object.hasOwn(decision, "projectId")).toBe(false);
  });

  it("does not promote a project policy into tenant-level authorization", async () => {
    const tenantId = "tenant-v3-no-project-escalation";
    const principalId = "principal-v3-no-project-escalation";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "b".repeat(64) });
    const now = 1_800_100_100_000;
    await configureDirectory(tenantId, keySet);

    const membershipTarget = {
      principalId, membershipId: "membership-v3-no-escalation", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertMembership",
        tenantId, projectId: null, nowMs: now, target: membershipTarget,
      }),
      tenantId, ...membershipTarget, now,
    });

    const resourceDigest = await sha256("null");
    const projectTarget = {
      projectId: "project-existing", principalId, action: "project.list",
      resourceDigest, effect: "allow", policyVersion: "project-policy-v1",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertProjectPolicy({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertProjectPolicy",
        tenantId, projectId: "project-existing", nowMs: now + 1, target: projectTarget,
      }),
      tenantId, ...projectTarget, now: now + 1,
    });

    const decision = await adapters.authorizationStore.authorizeTenantAction({
      tenantId, principalId, action: "project.list", resourceDigest,
      expectedMembershipVersion: 1,
    });
    expect(decision.effect).toBe("deny");
    expect(Object.hasOwn(decision, "projectId")).toBe(false);
  });

  it("rejects tenant scope substitution at the adapter before calling the Directory", async () => {
    const adapters = adaptersFor("tenant-v3-bound");
    await expect(adapters.authorizationStore.authorizeTenantAction({
      tenantId: "tenant-v3-other", principalId: "principal-v3", action: "project.list",
      resourceDigest: "a".repeat(64), expectedMembershipVersion: 1,
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
    await expect(adapters.provisioningStore.upsertTenantPolicy({
      tenantId: "tenant-v3-other", principalId: "principal-v3", action: "project.list",
      resourceDigest: "a".repeat(64), effect: "allow", policyVersion: "v1",
      status: "active", expectedVersion: 0, now: 1_800_100_200_000,
      assertion: "not-used",
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_SCOPE_MISMATCH" });
  });


  it("rejects wildcard action names rather than granting broad tenant authority", async () => {
    const adapters = adaptersFor("tenant-v3-no-wildcard-action");
    await expect(adapters.authorizationStore.authorizeTenantAction({
      tenantId: "tenant-v3-no-wildcard-action", principalId: "principal-v3",
      action: "*", resourceDigest: "b".repeat(64), expectedMembershipVersion: 1,
    })).rejects.toMatchObject({ code: "INVALID_TENANT_DIRECTORY_INPUT" });
  });

  it("reports schema version 3 after the additive tenant-policy migration", async () => {
    const tenantId = "tenant-v3-schema-version";
    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    const ping = await runInDurableObject(stub, instance => instance.ping());
    expect(ping).toEqual({ ok: true, schemaVersion: 3 });
  });
  it("atomically disables tenant policies and advances the epoch when membership is revoked", async () => {
    const tenantId = "tenant-v3-membership-revoke";
    const principalId = "principal-v3-membership-revoke";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "f".repeat(64) });
    const now = 1_800_100_600_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId, membershipId: "membership-v3-membership-revoke", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertMembership",
        tenantId, projectId: null, nowMs: now, target: membership,
      }),
      tenantId, ...membership, now,
    });

    const resourceDigest = await sha256("membership-revoke-resource");
    const policy = {
      principalId, action: "project.create", resourceDigest, effect: "allow",
      policyVersion: "tenant-policy-revoke-v1", status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertTenantPolicy({
      assertion: await adminAssertion(keySet, "upsertTenantPolicy", tenantId, now + 1, policy),
      tenantId, ...policy, now: now + 1,
    });

    const revoked = await adapters.provisioningStore.revokeMembership({
      assertion: await adminAssertion(keySet, "revokeMembership", tenantId, now + 2, {
        principalId, expectedVersion: 1,
      }),
      tenantId, principalId, expectedVersion: 1, now: now + 2,
    });
    expect(revoked.affectedTenantPolicyScopes).toEqual([{ action: "project.create", epoch: 2 }]);

    const decision = await adapters.authorizationStore.authorizeTenantAction({
      tenantId, principalId, action: "project.create", resourceDigest,
      expectedMembershipVersion: 2,
    });
    expect(decision).toMatchObject({ effect: "deny", membershipVersion: 2, policyScopeEpoch: 2 });
  });

  it("atomically disables tenant policies and advances the epoch when membership is suspended", async () => {
    const tenantId = "tenant-v3-membership-suspend";
    const principalId = "principal-v3-membership-suspend";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "e".repeat(64) });
    const now = 1_800_100_500_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId, membershipId: "membership-v3-membership-suspend", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertMembership",
        tenantId, projectId: null, nowMs: now, target: membership,
      }),
      tenantId, ...membership, now,
    });

    const resourceDigest = await sha256("membership-suspend-resource");
    const policy = {
      principalId, action: "project.create", resourceDigest, effect: "allow",
      policyVersion: "tenant-policy-suspend-v1", status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertTenantPolicy({
      assertion: await adminAssertion(keySet, "upsertTenantPolicy", tenantId, now + 1, policy),
      tenantId, ...policy, now: now + 1,
    });

    const suspendedMembership = {
      principalId, membershipId: membership.membershipId, role: "tenant-member",
      status: "suspended", expectedVersion: 1,
    };
    const suspended = await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertMembership",
        tenantId, projectId: null, nowMs: now + 2, target: suspendedMembership,
      }),
      tenantId, ...suspendedMembership, now: now + 2,
    });
    expect(suspended.affectedTenantPolicyScopes).toEqual([{ action: "project.create", epoch: 2 }]);

    const decision = await adapters.authorizationStore.authorizeTenantAction({
      tenantId, principalId, action: "project.create", resourceDigest,
      expectedMembershipVersion: 2,
    });
    expect(decision).toMatchObject({ effect: "deny", membershipVersion: 2, policyScopeEpoch: 2 });

    const stub = env.TENANT_DIRECTORY.get(env.TENANT_DIRECTORY.idFromName(tenantId));
    await runInDurableObject(stub, instance => {
      const rule = instance.ctx.storage.sql.exec(
        "SELECT status, version FROM tenant_action_policy_rules WHERE tenant_id=? AND principal_id=? AND action=? AND resource_digest=?",
        tenantId, principalId, "project.create", resourceDigest,
      ).one();
      expect(rule).toEqual({ status: "disabled", version: 2 });
      const audit = instance.ctx.storage.sql.exec(
        "SELECT operation, details_json FROM tenant_directory_audit_events WHERE tenant_id=? ORDER BY sequence DESC LIMIT 1",
        tenantId,
      ).one();
      expect(audit.operation).toBe("upsertMembership");
      expect(JSON.parse(audit.details_json).affectedTenantPolicyScopes).toEqual([{ action: "project.create", epoch: 2 }]);
    });
  });

  it("persists a tenant policy and authorizes its exact resource digest", async () => {
    const tenantId = "tenant-v3-policy-write";
    const principalId = "principal-v3-policy-write";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "d".repeat(64) });
    const now = 1_800_100_400_000;
    await configureDirectory(tenantId, keySet);

    const membership = {
      principalId, membershipId: "membership-v3-policy-write", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertMembership",
        tenantId, projectId: null, nowMs: now, target: membership,
      }),
      tenantId, ...membership, now,
    });

    const resourceDigest = await sha256('{"operation":"create","schema":"mb.resource.v1","type":"project_create_request"}');
    const target = {
      principalId, action: "project.create", resourceDigest, effect: "allow",
      policyVersion: "tenant-policy-v1", status: "active", expectedVersion: 0,
    };
    const saved = await adapters.provisioningStore.upsertTenantPolicy({
      assertion: await adminAssertion(keySet, "upsertTenantPolicy", tenantId, now + 1, target),
      tenantId, ...target, now: now + 1,
    });
    expect(saved).toMatchObject({
      tenantId, principalId, action: "project.create", resourceDigest,
      effect: "allow", policyVersion: "tenant-policy-v1", version: 1,
      policyScopeEpoch: 1,
    });

    const decision = await adapters.authorizationStore.authorizeTenantAction({
      tenantId, principalId, action: "project.create", resourceDigest,
      expectedMembershipVersion: 1,
    });
    expect(decision).toMatchObject({
      effect: "allow", decisionId: saved.decisionId,
      policyVersion: "tenant-policy-v1", policyRuleVersion: 1,
      policyScopeEpoch: 1,
    });
  });

  it("round-trips a tenant-bound admin assertion and rejects operation or target substitution", async () => {
    const tenantId = "tenant-v3-provisioning-assertion";
    const keySet = JSON.stringify({ test: "c".repeat(64) });
    const now = 1_800_100_300_000;
    const target = {
      principalId: "principal-v3-assertion", action: "project.create",
      resourceDigest: "c".repeat(64), effect: "allow",
      policyVersion: "tenant-policy-v1", status: "active", expectedVersion: 0,
    };
    const assertion = await adminAssertion(keySet, "upsertTenantPolicy", tenantId, now, target);
    const expected = {
      subject: "tenant-directory-provisioner",
      operation: "upsertTenantPolicy",
      tenantId,
      projectId: null,
      nowMs: now,
      target,
    };

    const verified = await verifyTenantDirectoryAdminAssertion(keySet, assertion, expected);
    expect(verified).toMatchObject({
      subject: "tenant-directory-provisioner",
      operation: "upsertTenantPolicy",
      tenantId,
    });
    await expect(verifyTenantDirectoryAdminAssertion(keySet, assertion, {
      ...expected,
      operation: "upsertProjectPolicy",
      projectId: "project-v3",
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });
    await expect(verifyTenantDirectoryAdminAssertion(keySet, assertion, {
      ...expected,
      target: { ...target, policyVersion: "substituted-policy" },
    })).rejects.toMatchObject({ code: "TENANT_DIRECTORY_ADMIN_ASSERTION_REJECTED" });
  });;

});
