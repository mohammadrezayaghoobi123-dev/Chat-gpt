import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createTenantDirectoryAdminAssertion } from "../identity/tenant-directory-assertion.js";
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
  it("authorizes an exact tenant resource without fabricating a project scope", async () => {
    const tenantId = "tenant-v3-exact";
    const principalId = "principal-v3-exact";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "v".repeat(64) });
    const now = 1_800_100_000_000;
    await configureDirectory(tenantId, keySet);

    const membershipTarget = {
      principalId, membershipId: "membership-v3-exact", role: "tenant-member",
      status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertMembership({
      assertion: await createTenantDirectoryAdminAssertion(keySet, "test", {
        subject: "tenant-directory-provisioner", operation: "upsertMembership",
        tenantId, projectId: null, nowMs: now, target: membershipTarget,
      }),
      tenantId, ...membershipTarget, now,
    });

    const resourceDigest = await sha256('{"operation":"list","schema":"mb.resource.v1","type":"project_collection"}');
    const policyTarget = {
      principalId, action: "project.list", resourceDigest, effect: "allow",
      policyVersion: "tenant-policy-v1", status: "active", expectedVersion: 0,
    };
    await adapters.provisioningStore.upsertTenantPolicy({
      assertion: await adminAssertion(keySet, "upsertTenantPolicy", tenantId, now + 1, policyTarget),
      tenantId, ...policyTarget, now: now + 1,
    });

    const decision = await adapters.authorizationStore.authorizeTenantAction({
      tenantId, principalId, action: "project.list", resourceDigest,
      expectedMembershipVersion: 1,
    });
    expect(decision).toMatchObject({
      tenantId, principalId, action: "project.list", resourceDigest,
      membershipId: "membership-v3-exact", membershipVersion: 1,
      effect: "allow", policyVersion: "tenant-policy-v1", policyRuleVersion: 1,
    });
    expect(Object.hasOwn(decision, "projectId")).toBe(false);
  });

  it("does not promote a project policy into tenant-level authorization", async () => {
    const tenantId = "tenant-v3-no-project-escalation";
    const principalId = "principal-v3-no-project-escalation";
    const adapters = adaptersFor(tenantId);
    const keySet = JSON.stringify({ test: "w".repeat(64) });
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
});
